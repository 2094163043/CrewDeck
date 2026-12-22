import { common, Want } from '@kit.AbilityKit';
import { systemParameter } from '@kit.BasicServicesKit';
import { notificationManager } from '@kit.NotificationKit';
import { webview } from '@kit.ArkWeb';
import { UpdateChecker } from '../updater/UpdateChecker';
import { ServerStore } from '../store/ServerStore';

// 与 mobile-harmony/AppScope/app.json5 的 versionName 保持一致。
const APP_VERSION = '1.4.4';
const NOTIFICATION_CHANNEL = 'tailai_tasks';
const METHOD_NAMES: string[] = ['dispatch', 'navigate'];

interface BridgeReply {
  ok: boolean;
  value?: string;
  error?: string;
}

/**
 * 页面与原生的唯一通道。只接受固定方法名，来源限于本包连接页与已配置服务器。
 * JavaScript 调用返回 Promise；不支持的能力返回稳定的 supported:false 对象。
 */
export class NativeBridge {
  private currentUrl = '';
  private rawfileUrl = '';
  private rawfileReady = false;
  private checker: UpdateChecker;
  private proxy: object;

  constructor(
    private context: common.UIAbilityContext,
    private controller: webview.WebviewController,
    private store: ServerStore,
    private runOnUI: (action: () => void) => void,
    private onOpenPicker: () => void,
    private onNavigate: (url: string) => void,
    private emitEvent: (type: string, payload: string) => void
  ) {
    this.checker = new UpdateChecker(context, store, emitEvent, (url: string) => this.open(url));
    this.proxy = {
      dispatch: (method: string, rawArgs: string): string => this.dispatch(method, rawArgs),
      navigate: (rawUrl: string): string => this.navigate(rawUrl)
    };
    // ArkWeb javaScriptProxy 只注册白名单方法，页面不能调用任意原生命令。
    controller.addJavascriptProxy(this.proxy, 'TailAINativeInternal', METHOD_NAMES);
  }

  /** 首次进入或返回连接页时，先把下一帧标记为可信 rawfile。 */
  armRawfile(): void {
    this.rawfileReady = true;
  }

  setCurrentUrl(url: string): void {
    if (!url) {
      this.currentUrl = '';
      return;
    }
    if (this.rawfileReady && url.indexOf('/connect/index.html') !== -1) {
      // 以 ArkWeb 实际报告的 rawfile URL 为准，不假定内部资源协议或固定主机名。
      this.rawfileUrl = url;
    }
    this.rawfileReady = false;
    this.currentUrl = url;
  }

  isAllowedUrl(url: string): boolean {
    if (!url) {
      return false;
    }
    if (this.rawfileUrl && url === this.rawfileUrl) {
      return true;
    }
    return this.origin(url) !== '' && this.origin(url) === ServerStore.originOf(this.store.current().url);
  }

  inject(): void {
    if (!this.isAllowedUrl(this.currentUrl)) {
      return;
    }
    this.controller.evaluateJavaScript(this.injectionScript());
  }

  emit(type: string, payload: string): void {
    if (!this.isAllowedUrl(this.currentUrl)) {
      return;
    }
    const safePayload = payload || '{}';
    const script = "window.__tailaiNativeEvent && window.__tailaiNativeEvent('" + type +
      "'," + safePayload + ");";
    this.controller.evaluateJavaScript(script);
  }

  deliverTask(scope: string, id: string): void {
    if (!scope || !id || !this.isAllowedUrl(this.currentUrl)) {
      return;
    }
    const args = JSON.stringify([scope.slice(0, 120), id.slice(0, 160)]);
    this.controller.evaluateJavaScript(
      "window.__tailaiOpenTask && window.__tailaiOpenTask.apply(null," + args + ");"
    );
  }

  /** 拒绝未配置来源的站内跳转；外部网页交给系统浏览器，避免扩大桥接权限。 */
  acceptNavigation(rawUrl: string): boolean {
    if (this.isAllowedUrl(rawUrl)) {
      return true;
    }
    if (this.isAllowedExternalUrl(rawUrl)) {
      this.open(rawUrl);
    }
    return false;
  }

  destroy(): void {
    this.controller.removeJavascriptProxy('TailAINativeInternal');
  }

  private dispatch(method: string, rawArgs: string): string {
    try {
      if (!this.isAllowedUrl(this.currentUrl)) {
        return this.error('origin_not_allowed');
      }
      let args: Array<Record<string, string | boolean> | string | undefined> = [];
      if (rawArgs) {
        const parsed = JSON.parse(rawArgs) as Array<Record<string, string | boolean> | string | undefined>;
        if (!Array.isArray(parsed)) {
          return this.error('invalid_payload');
        }
        args = parsed;
      }
      switch (method) {
        case 'setTheme':
          return this.setTheme(args[0], args[1]);
        case 'notify':
          return this.notify(args[0]);
        case 'openServerPicker':
          this.runOnUI(() => this.onOpenPicker());
          return this.ok('{"opened":true}');
        case 'checkShellUpdate':
          return this.ok(JSON.stringify({ status: this.checker.check(APP_VERSION, typeof args[0] === 'string' ? args[0] : '') }));
        case 'installShellUpdate':
          this.checker.install(this.payloadText(args[0]));
          return this.ok('{"status":"requested"}');
        case 'openExternal':
          return this.openExternal(this.payloadText(args[0]));
        case 'pcBridgeStatus':
        case 'pcBridgeStart':
        case 'pcBridgeStop':
          return this.ok(JSON.stringify({ running: false, supported: false, reason: '移动端不支持本机桥接' }));
        default:
          return this.error('unknown_method');
      }
    } catch (error) {
      const business = error as BusinessError;
      const message = business && business.message ? business.message : 'native_error';
      return this.error(message === 'update_not_ready' ? message : 'native_error');
    }
  }

  private navigate(rawUrl: string): string {
    if (this.currentUrl !== this.rawfileUrl || !this.rawfileUrl) {
      return this.error('origin_not_allowed');
    }
    const url = ServerStore.normalizeUrl(rawUrl);
    if (!url) {
      return this.error('unsupported_url');
    }
    const profiles = this.store.profiles();
    let profile = profiles.find((item: ServerProfile) => item.url === url);
    if (!profile) {
      profile = this.store.add(ServerStore.defaultName(url), url);
    } else {
      this.store.select(profile);
    }
    this.emitEvent('server', JSON.stringify({ id: profile.id, url: profile.url }));
    this.runOnUI(() => this.onNavigate(profile.url));
    return this.ok(JSON.stringify({ opened: true, url: profile.url }));
  }

  private setTheme(
    themeValue: Record<string, string | boolean> | string | undefined,
    bgValue: Record<string, string | boolean> | string | undefined
  ): string {
    const theme = typeof themeValue === 'string' ? themeValue : 'system';
    const bgHex = ServerStore.normalizeBg(bgValue);
    this.store.saveTheme(theme, bgHex);
    this.runOnUI(() => {
      this.context.windowStage.getMainWindow().then((window: window.Window) => {
        window.setWindowBackgroundColor(bgHex);
        window.setWindowSystemBarProperties({ isStatusBarLightIcon: theme !== 'light' });
      });
    });
    return this.ok(JSON.stringify({ theme, bgHex }));
  }

  private notify(value: Record<string, string | boolean> | string | undefined): string {
    const item = typeof value === 'object' && value !== null ? value : {};
    const title = (typeof item.title === 'string' ? item.title : '').trim().slice(0, 120);
    const body = (typeof item.body === 'string' ? item.body : '').trim().slice(0, 1000);
    const scope = (typeof item.scope === 'string' ? item.scope : 'default').trim().slice(0, 120);
    const id = (typeof item.id === 'string' ? item.id : title).trim().slice(0, 160);
    if (!title || !id) {
      return this.error('invalid_payload');
    }
    this.runOnUI(() => {
      notificationManager.requestEnableNotification().then(() => {
        this.publish(title, body || title, scope, id);
      }).catch(() => {
        this.emitEvent('notification-permission', '{"granted":false}');
      });
    });
    return this.ok(JSON.stringify({ requested: true, id }));
  }

  private publish(title: string, body: string, scope: string, id: string): void {
    const slot: notificationManager.NotificationSlot = {
      id: NOTIFICATION_CHANNEL,
      name: '任务提醒',
      description: 'CrewDeck 任务完成与重要状态提醒',
      type: notificationManager.NotificationSlotType.SOCIAL_COMMUNICATION,
      level: notificationManager.NotificationLevel.LEVEL_DEFAULT
    };
    notificationManager.createNotificationChannel(slot);
    const request: notificationManager.NotificationRequest = {
      id: NativeBridge.notificationId(scope, id),
      slotType: notificationManager.SlotType.SLOT_TYPE_CONTENT,
      content: {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_TYPE_BASIC_TEXT,
        content: {
          notificationTitle: { title },
          content: { detail: body }
        } as notificationManager.NotificationBasicContent
      },
      extraAgent: {
        bundleName: this.context.abilityInfo.bundleName,
        abilityName: this.context.abilityInfo.name
      },
      want: {
        parameters: { scope, id }
      }
    };
    notificationManager.publishNotification(request, (error: BusinessError) => {
      if (error) {
        this.emitEvent('notification', JSON.stringify({ status: 'error', id }));
      }
    });
    this.emitEvent('notification', JSON.stringify({ status: 'published', id }));
  }

  private openExternal(raw: string): string {
    if (!this.isAllowedExternalUrl(raw)) {
      return this.error('unsupported_url');
    }
    this.open(raw);
    return this.ok('{"opened":true}');
  }

  private isAllowedExternalUrl(raw: string): boolean {
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:') {
        return true;
      }
      return url.protocol === 'http:' && (url.hostname === '127.0.0.1' ||
        url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]');
    } catch (_) {
      return false;
    }
  }

  private open(raw: string): void {
    this.runOnUI(() => {
      const market = /^https:\/\/(appgallery\.huawei\.com|m\.market\.huawei\.com)\//i.test(raw);
      const want: Want = {
        action: market ? 'ohos.want.action.appMarket' : 'ohos.want.action.view',
        uri: raw,
        flags: Want.FLAG_ACTIVITY_NEW_TASK
      };
      this.context.startAbility(want, (error: BusinessError) => {
        if (error) {
          this.emitEvent('external', JSON.stringify({ status: 'error', message: 'open_failed' }));
        }
      });
    });
  }

  private origin(raw: string): string {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return '';
      }
      return ServerStore.normalizeUrl(url.origin) || '';
    } catch (_) {
      return '';
    }
  }

  private payloadText(value: Record<string, string | boolean> | string | undefined): string {
    if (typeof value === 'string') {
      return value;
    }
    return value && typeof value === 'object' ? JSON.stringify(value) : '';
  }

  private ok(value: string): string {
    return JSON.stringify({ ok: true, value: JSON.parse(value) });
  }

  private error(reason: string): string {
    return JSON.stringify({ ok: false, error: reason });
  }

  private static notificationId(scope: string, id: string): number {
    const key = scope + ':' + id;
    let hash = 0;
    for (let index = 0; index < key.length; index++) {
      hash = (31 * hash + key.charCodeAt(index)) | 0;
    }
    return hash & 0x7fffffff;
  }

  private arch(): string {
    try {
      const value = systemParameter.getParameterSync('ohos.constants.product.cpu.abilist');
      return value.indexOf('arm64') !== -1 ? 'arm64' : (value.indexOf('x86_64') !== -1 ? 'x64' : 'unknown');
    } catch (_) {
      return 'unknown';
    }
  }

  private injectionScript(): string {
    return `(function () {
  if (window.TailAINative && window.TailAINative.__tailaiInjected) return;
  var native = window.TailAINativeInternal;
  function call(method, args) {
    return new Promise(function (resolve, reject) {
      try {
        var reply = native ? native.dispatch(method, JSON.stringify(args || [])) : '';
        var result = reply ? JSON.parse(reply) : {ok:false,error:'native_unavailable'};
        if (result && result.ok) resolve(result.value === undefined ? null : result.value);
        else reject(new Error((result && result.error) || 'native_error'));
      } catch (error) { reject(error); }
    });
  }
  var api = {
    version: '${APP_VERSION}',
    protocolVersion: 1,
    platform: 'harmony',
    arch: '${this.arch()}',
    capabilities: {updater:true, pcBridge:false, serverSwitcher:true, notify:true, themeSync:true},
    setTheme: function (theme, bgHex) { return call('setTheme', [theme, bgHex]); },
    notify: function (payload) { return call('notify', [payload]); },
    openServerPicker: function () { return call('openServerPicker', []); },
    checkShellUpdate: function (serverUrl) { return call('checkShellUpdate', [serverUrl || '']); },
    installShellUpdate: function (payload) { return call('installShellUpdate', [payload]); },
    openExternal: function (url) { return call('openExternal', [url]); },
    pcBridgeStatus: function () { return call('pcBridgeStatus', []); },
    pcBridgeStart: function (cfg) { return call('pcBridgeStart', [cfg || {}]); },
    pcBridgeStop: function () { return call('pcBridgeStop', []); }
  };
  Object.defineProperty(api, '__tailaiInjected', {value:true});
  Object.defineProperty(window, 'TailAINative', {value:api, configurable:false, writable:false});
  window.__tailaiNavigate = window.__tailaiNavigate || function () {};
  if (typeof window.__tailaiNativeEvent === 'function') {
    window.__tailaiNativeEvent('native-ready', {version:api.version, protocolVersion:1, platform:'harmony', capabilities:api.capabilities});
  }
})();`;
  }
}
