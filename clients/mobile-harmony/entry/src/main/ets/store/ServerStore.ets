import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { preferences } from '@kit.ArkData';

/** 仅保存连接信息与外观，不保存密码、令牌或订阅密钥。 */
export interface ServerProfile {
  id: string;
  name: string;
  url: string;
}

/** 跨页面传递的待打开任务。 */
export interface PendingTask {
  scope: string;
  id: string;
}

const STORE_NAME = 'tailai';
const SERVERS_KEY = 'servers';
const ACTIVE_KEY = 'active_server';
const THEME_KEY = 'theme';
const BG_KEY = 'bg_hex';

/** ArkData preferences 负责原生档案；网页档案仍由共享连接页自行管理。 */
export class ServerStore {
  private prefs: preferences.Preferences;

  constructor(context: common.Context) {
    this.prefs = preferences.getSharedPreferencesSync(context, STORE_NAME);
  }

  profiles(): ServerProfile[] {
    const raw = this.prefs.getSync(SERVERS_KEY, '[]');
    const text = typeof raw === 'string' ? raw : '[]';
    try {
      const value = JSON.parse(text) as ServerProfile[];
      if (!Array.isArray(value)) {
        return [];
      }
      const result: ServerProfile[] = [];
      const urls: string[] = [];
      for (const item of value) {
        const url = ServerStore.normalizeUrl(item.url);
        if (!url || urls.indexOf(url) !== -1) {
          continue;
        }
        urls.push(url);
        result.push({
          id: typeof item.id === 'string' && item.id.length > 0 ? item.id : util.generateRandomUUID(),
          name: typeof item.name === 'string' && item.name.trim().length > 0 ?
            item.name.trim().slice(0, 60) : ServerStore.defaultName(url),
          url
        });
      }
      return result;
    } catch (_) {
      return [];
    }
  }

  current(): ServerProfile {
    const values = this.profiles();
    const active = this.prefs.getSync(ACTIVE_KEY, '') as string;
    const current = values.find((item: ServerProfile) => item.id === active);
    if (current) {
      return current;
    }
    return values.length > 0 ? values[0] : { id: 'default', name: 'CrewDeck', url: 'https://hub.example.com' };
  }

  add(name: string, url: string): ServerProfile {
    const normalized = ServerStore.normalizeUrl(url);
    if (!normalized) {
      throw new Error('请输入有效的服务器地址');
    }
    const profile: ServerProfile = {
      id: util.generateRandomUUID(),
      name: name.trim().slice(0, 60) || ServerStore.defaultName(normalized),
      url: normalized
    };
    const values = this.profiles().filter((item: ServerProfile) => item.url !== normalized);
    values.push(profile);
    this.write(SERVERS_KEY, JSON.stringify(values));
    this.select(profile);
    return profile;
  }

  select(profile: ServerProfile): void {
    this.write(ACTIVE_KEY, profile.id);
  }

  theme(): string {
    const value = this.prefs.getSync(THEME_KEY, 'dark') as string;
    return ServerStore.normalizeTheme(value);
  }

  bgHex(): string {
    const value = this.prefs.getSync(BG_KEY, '#101214') as string;
    return ServerStore.normalizeBg(value);
  }

  saveTheme(theme: string, bgHex: string): void {
    const allowed = ServerStore.normalizeTheme(theme);
    this.write(THEME_KEY, allowed);
    this.write(BG_KEY, ServerStore.normalizeBg(bgHex));
  }

  private write(key: string, value: string): void {
    // 启动首帧只读取；网页设置主题时调用，写失败由调用方统一提示。
    this.prefs.putSync(key, value);
    this.prefs.flush();
  }

  static defaultName(url: string): string {
    try {
      return new URL(url).hostname || 'CrewDeck';
    } catch (_) {
      return 'CrewDeck';
    }
  }

  static normalizeTheme(theme: string): string {
    return theme === 'light' || theme === 'system' ? theme : 'dark';
  }

  static normalizeBg(value: string): string {
    return /^#[0-9a-fA-F]{6}$/.test(value || '') ? value : '#101214';
  }

  static normalizeUrl(raw: string): string {
    const input = (raw || '').trim();
    if (!input) {
      return '';
    }
    try {
      const url = new URL(input.includes('://') ? input : 'https://' + input);
      const scheme = url.protocol.replace(':', '').toLowerCase();
      const host = url.hostname.toLowerCase();
      if (!host || url.username || url.password || url.search || url.hash) {
        return '';
      }
      if (scheme !== 'https' && !(scheme === 'http' && ServerStore.isCleartextHost(host))) {
        return '';
      }
      const hostname = host.indexOf(':') !== -1 ? '[' + host + ']' : host;
      return scheme + '://' + hostname + (url.port ? ':' + url.port : '');
    } catch (_) {
      return '';
    }
  }

  static originOf(raw: string): string {
    return ServerStore.normalizeUrl(raw);
  }

  private static isCleartextHost(host: string): boolean {
    if (host === 'localhost' || host === '::1') {
      return true;
    }
    const parts = host.split('.');
    if (parts.length !== 4) {
      return false;
    }
    const values: number[] = [];
    for (const part of parts) {
      const value = Number(part);
      if (!Number.isInteger(value) || value < 0 || value > 255) {
        return false;
      }
      values.push(value);
    }
    return values[0] === 127 || (values[0] === 100 && values[1] >= 64 && values[1] <= 127);
  }
}
