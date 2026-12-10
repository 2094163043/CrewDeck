import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { NativeBridge } from '../bridge/NativeBridge';
import { ServerStore, ServerProfile, PendingTask } from '../store/ServerStore';

/** ArkWeb 主容器：连接页与远端工作台共用同一原生桥。 */
@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge: NativeBridge | undefined;
  private store: ServerStore | undefined;
  private pageReady = false;
  private rawfileUrl = '';
  private rawfilePending = false;
  private pageSrc: string | Resource = $rawfile('connect/index.html');

  @StorageLink('tailaiTheme') theme: string = 'dark';
  @StorageLink('tailaiBgHex') bgHex: string = '#101214';
  @StorageLink('tailaiServerStore') storedStore: ServerStore | null = null;
  @StorageLink('tailaiPendingTask') pendingTask: PendingTask | null = null;
  @StorageLink('tailaiAddedServer') addedServer: ServerProfile = { id: '', name: '', url: '' };

  aboutToAppear(): void {
    const context = getContext(this) as common.UIAbilityContext;
    this.store = this.storedStore || new ServerStore(context);
    AppStorage.setOrCreate<ServerStore | null>('tailaiServerStore', this.store);
    this.bridge = new NativeBridge(
      context,
      this.controller,
      this.store,
      (action: () => void) => getUIContext().runInMainThread(action),
      () => this.showServerPicker(),
      (url: string) => this.enterServer(url),
      (type: string, payload: string) => this.emit(type, payload)
    );
    this.controller.setDownloadDelegate({
      onBeforeDownload: (_url: string) => {
        // 文件下载仍由网页自身处理，原生桥不暴露任意文件写入能力。
      }
    });
  }

  aboutToDisappear(): void {
    this.bridge?.destroy();
    this.bridge = undefined;
    this.pageReady = false;
  }

  build() {
    Column() {
      Web({
        src: this.pageSrc,
        controller: this.controller
      })
        .width('100%')
        .height('100%')
        .backgroundColor(this.bgHex)
        .domStorageAccess(true)
        .javaScriptAccess(true)
        .databaseAccess(true)
        .fileAccess(true)
        .mixedMode(webview.MixedMode.None)
        .cacheMode(webview.CacheMode.Default)
        .onPageBegin((event) => this.onPageBegin(event.url))
        .onPageFinish((event) => this.onPageFinish(event.url))
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.bgHex)
  }

  @Watch('deliverPendingTask')
  private pendingTaskChanged(): void {
    this.deliverPendingTask();
  }

  @Watch('onAddedServerChanged')
  private addedServerChanged(): void {
    this.onAddedServerChanged();
  }

  private onPageBegin(url: string): void {
    this.pageReady = false;
    if (this.rawfilePending && url.indexOf('/connect/index.html') !== -1) {
      this.rawfileUrl = url;
      this.rawfilePending = false;
    }
    this.bridge?.setCurrentUrl(url);
    if (!this.bridge || !this.bridge.acceptNavigation(url)) {
      this.showConnect();
      return;
    }
    // 在页面脚本执行前注入原生对象，同时 onPageFinish 再补一次。
    this.bridge.inject();
  }

  private onPageFinish(url: string): void {
    this.pageReady = Boolean(this.bridge && this.bridge.isAllowedUrl(url));
    if (this.bridge && this.pageReady) {
      this.bridge.inject();
      this.deliverPendingTask();
    }
  }

  private emit(type: string, payload: string): void {
    this.bridge?.emit(type, payload);
  }

  private enterServer(url: string): void {
    if (!this.store || !this.bridge) {
      return;
    }
    const normalized = ServerStore.normalizeUrl(url);
    if (!normalized) {
      return;
    }
    const profile = this.store.profiles().find((item: ServerProfile) => item.url === normalized) ||
      this.store.add(ServerStore.defaultName(normalized), normalized);
    this.store.select(profile);
    this.bridge.setCurrentUrl('');
    this.pageReady = false;
    this.controller.loadUrl(profile.url + '/');
    this.emit('server', JSON.stringify({ id: profile.id, url: profile.url }));
  }

  private onAddedServerChanged(): void {
    if (this.addedServer.id && this.addedServer.url) {
      this.enterServer(this.addedServer.url);
      AppStorage.setOrCreate<ServerProfile>('tailaiAddedServer', { id: '', name: '', url: '' });
    }
  }

  private showServerPicker(): void {
    if (!this.store) {
      return;
    }
    const current = this.store.current();
    const buttons: Array<{ value: string, action: () => void }> = this.store.profiles()
      .map((profile: ServerProfile) => ({
        value: profile.name + (profile.id === current.id ? '（当前）' : ''),
        action: () => this.enterServer(profile.url)
      }));
    buttons.push({ value: '添加服务器', action: () => this.addServer() });
    buttons.push({ value: '返回连接页', action: () => this.showConnect() });
    buttons.push({ value: '取消', action: () => {} });
    ActionSheet.show({ title: '选择服务器', autoCancel: true, buttons });
  }

  private addServer(): void {
    router.pushUrl({ url: 'pages/AddServer' }).catch(() => {});
  }

  private showConnect(): void {
    if (!this.bridge || !this.rawfileUrl) {
      return;
    }
    this.bridge.armRawfile();
    this.bridge.setCurrentUrl('');
    this.pageReady = false;
    this.controller.loadUrl(this.rawfileUrl);
  }

  private deliverPendingTask(): void {
    if (!this.pageReady || !this.bridge || !this.pendingTask) {
      return;
    }
    const task = this.pendingTask;
    AppStorage.setOrCreate<PendingTask | null>('tailaiPendingTask', null);
    this.bridge.deliverTask(task.scope, task.id);
  }

  onBackPress(): boolean {
    if (this.controller.accessBackward()) {
      return true;
    }
    if (this.bridge && !this.bridge.isAllowedUrl(this.controller.getUrl())) {
      this.showConnect();
      return true;
    }
    if (this.rawfileUrl && this.controller.getUrl() === this.rawfileUrl) {
      return false;
    }
    this.showConnect();
    return true;
  }
}
