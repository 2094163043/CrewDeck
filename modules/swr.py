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

    def invalidate(self):
        self.generation += 1
        self.updated = 0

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

    async def get(self, initial, refresh, force=False, *, warm_after: float | None = None):
        task = None
        async with self.lock:
            if self.value is None:
                saved = self.db.get_setting(self.key) if self.db else None
                self.value = saved['value'] if saved else initial()
                self.updated = saved['ts'] if saved and not self.generation else 0
            # 没有可展示的初值时，首批读者共同等待首次填充。
            if self.value is None:
                force = True
            if not force:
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
        return value
