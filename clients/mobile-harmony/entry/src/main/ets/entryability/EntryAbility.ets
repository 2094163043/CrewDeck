import { Ability, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { ServerStore, PendingTask } from '../store/ServerStore';

/** 原生壳入口：先恢复窗口外观，再加载 ArkWeb 页面。 */
export default class EntryAbility extends Ability {
  private store: ServerStore | undefined;

  onCreate(want: Want): void {
    this.store = new ServerStore(this.context);
    const task = EntryAbility.taskFromWant(want);
    if (task) {
      AppStorage.setOrCreate<PendingTask | null>('tailaiPendingTask', task);
    } else {
      AppStorage.setOrCreate<PendingTask | null>('tailaiPendingTask', null);
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    const theme = this.store ? this.store.theme() : 'dark';
    const bgHex = this.store ? this.store.bgHex() : '#101214';
    AppStorage.setOrCreate<string>('tailaiTheme', theme);
    AppStorage.setOrCreate<string>('tailaiBgHex', bgHex);
    AppStorage.setOrCreate<ServerStore | null>('tailaiServerStore', this.store || null);
    // loadContent 前设置原生窗口，首帧不再露出默认白色背景。
    windowStage.getMainWindow().then((mainWindow: window.Window) => {
      mainWindow.setWindowBackgroundColor(bgHex);
      const darkBackground = EntryAbility.isDarkColor(bgHex);
      mainWindow.setWindowSystemBarProperties({ isStatusBarLightIcon: darkBackground });
    });
    this.context.windowStage = windowStage;
    windowStage.loadContent('pages/Index');
  }

  onNewWant(want: Want): void {
    const task = EntryAbility.taskFromWant(want);
    if (task) {
      AppStorage.setOrCreate<PendingTask | null>('tailaiPendingTask', task);
    }
  }

  onWindowStageDestroy(): void {
    AppStorage.delete('tailaiServerStore');
  }

  onDestroy(): void {
    this.store = undefined;
  }

  private static taskFromWant(want: Want): PendingTask | null {
    const values = want.parameters;
    if (!values) {
      return null;
    }
    const scope = values['scope'];
    const id = values['id'];
    if (typeof scope !== 'string' || typeof id !== 'string' || !scope.trim() || !id.trim()) {
      return null;
    }
    return { scope: scope.trim().slice(0, 120), id: id.trim().slice(0, 160) };
  }

  private static isDarkColor(hex: string): boolean {
    const value = hex.replace('#', '');
    const red = parseInt(value.substring(0, 2), 16);
    const green = parseInt(value.substring(2, 4), 16);
    const blue = parseInt(value.substring(4, 6), 16);
    return (red * 299 + green * 587 + blue * 114) / 1000 < 128;
  }
}
