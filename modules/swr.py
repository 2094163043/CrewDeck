import asyncio
import time


class Snapshot:
    def __init__(self, key, ttl, db=None):
        self.key = 'swr_' + key
        self.ttl = ttl
        self.db = db
        self.value = None
        self.updated = 0
        self.task = None
        self.lock = asyncio.Lock()
        self.generation = 0
        # 记录当前在途任务是否为强刷，避免强刷复用仍在跑的非强刷预热任务。
        self._task_force = False
        # 单调递增的请求/写入序号：旧任务晚完成时不得覆盖新任务的写回结果。
        self._seq = 0
        self._written_seq = 0
        # 在途任务集合：强刷绕过非强刷任务时旧任务仍保留在这里统一消费异常。
        self._pending_tasks = set()
        # 是否已持有真实快照（内存写入或持久化水合）；仅 initial() 占位不算快照。
        self._has_snapshot = False
        # 本进程是否至少完成过一次真实刷新（含单卡合并写回）。
        self._completed_refresh = False
        # 本进程已应用的持久化版本（settings.updated_at），用于蓝绿读穿透。
        self._persisted_updated_at = 0.0

    def invalidate(self):
        self.generation += 1
        self.updated = 0

    def _read_persisted_locked(self):
        """读取数据库中的持久化记录，返回 (记录是否存在, 有效快照, 落库 updated_at)。"""
        if self.db is None:
            return False, None, 0.0
        raw = None
        meta_ts = 0.0
        getter = getattr(self.db, 'get_setting_with_meta', None)
        if callable(getter):
            try:
                raw, updated_at = getter(self.key)
                meta_ts = float(updated_at or 0.0)
            except Exception:
                raw = None
                meta_ts = 0.0
        if raw is None and not callable(getter):
            try:
                raw = self.db.get_setting(self.key)
            except Exception:
                raw = None
        elif raw is None:
            # get_setting_with_meta 缺失或异常时回退旧接口，避免丢失既有持久化水合能力。
            try:
                raw = self.db.get_setting(self.key)
            except Exception:
                raw = None
        saved = raw if isinstance(raw, dict) and 'value' in raw else None
        return raw is not None, saved, meta_ts

    def _sync_persisted_locked(self) -> bool:
        """蓝绿多实例读穿透：库中版本更新时立即重水合内存快照。"""
        exists, saved, meta_ts = self._read_persisted_locked()
        if not exists:
            return False
        version = meta_ts
        if version <= 0 and saved is not None:
            try:
                version = float(saved.get('ts') or 0.0)
            except (TypeError, ValueError):
                version = 0.0
        if saved is not None and (not self._has_snapshot or version > self._persisted_updated_at):
            self.value = saved.get('value')
            self.updated = saved.get('ts', 0) if not self.generation else 0
            self._has_snapshot = True
            self._persisted_updated_at = max(self._persisted_updated_at, version)
        elif version > self._persisted_updated_at:
            self._persisted_updated_at = version
        return True

    def _spawn(self, refresh, defer, seq):
        """创建刷新任务并登记，返回可等待的任务对象。"""
        task = asyncio.create_task(self._refresh(refresh, defer, self.generation, seq))
        # self.task 始终指向最新任务，兼容外部按单任务取消/等待的调用方。
        self.task = task
        self._task_force = not defer
        self._pending_tasks.add(task)

        def _finished(done):
            self._pending_tasks.discard(done)
            if not done.cancelled():
                # 主动取回异常，避免后台任务出现未消费告警。
                done.exception()

        task.add_done_callback(_finished)
        return task

    async def peek(self, initial=None):
        """只读取当前内存或持久化快照，绝不触发后台刷新。"""
        async with self.lock:
            self._sync_persisted_locked()
            if self.value is None and initial is not None:
                self.value = initial()
            return self.value

    async def get(self, initial, refresh, force=False, *, warm_after: float | None = None,
                  auto_refresh: bool = True):
        task = None
        async with self.lock:
            db_record_exists = self._sync_persisted_locked()
            if self.value is None:
                self.value = initial()
            # 没有可展示的初值时，首批读者共同等待首次填充。
            if self.value is None:
                force = True
            elif not force:
                if not auto_refresh:
                    # 只读缓存：已有真实快照/持久化记录/本进程刷新结果时直接返回；
                    # 仅数据库完全没有持久化记录且本进程从未刷新过时允许冷启动拉取一次。
                    if (self._has_snapshot or self._completed_refresh
                            or db_record_exists or self.updated > 0):
                        return self.value
                    force = True
                else:
                    age = time.time() - self.updated
                    if age < self.ttl and (warm_after is None or age < warm_after):
                        return self.value
            running = self.task is not None and not self.task.done()
            if force:
                if running and self._task_force:
                    # 并发的多个强刷复用同一笔在途强刷任务（单飞保护）。
                    task = self.task
                else:
                    # 在途任务为非强刷预热时不得复用，必须另起一笔 defer=False 的强刷任务；
                    # 旧任务仍会完成，但写入序号保护其不得覆盖较新的强刷结果。
                    self._seq += 1
                    task = self._spawn(refresh, False, self._seq)
            else:
                if running:
                    # 任意在途任务存在时普通刷新不重复创建，立即返回当前值。
                    return self.value
                self._seq += 1
                task = self._spawn(refresh, True, self._seq)
        if force:
            return await asyncio.shield(task)
        return self.value

    async def update_value(self, mutator):
        """原子更新快照值并持久化，供单引擎刷新结果原位合并。"""
        async with self.lock:
            self._sync_persisted_locked()
            current = self.value
            if current is None:
                self._sync_persisted_locked()
                current = self.value
            value = mutator(current)
            self._seq += 1
            self._written_seq = self._seq
            stamp = time.time()
            self.value, self.updated = value, stamp
            self._has_snapshot = True
            self._completed_refresh = True
            if self.db:
                self.db.set_setting(self.key, {'ts': stamp, 'value': value})
            return value

    async def _refresh(self, refresh, defer, generation, seq):
        if defer:
            await asyncio.sleep(0.05)
        value = await refresh()
        # 仅允许较新的任务写回；早先未完成的普通任务不得覆盖后续强刷结果。
        if seq < self._written_seq:
            return value
        self._written_seq = seq
        stamp = time.time() if generation == self.generation else 0
        if self.db:
            self.db.set_setting(self.key, {'ts': stamp, 'value': value})
        self.value, self.updated = value, stamp
        self._has_snapshot = True
        self._completed_refresh = True
        return value
