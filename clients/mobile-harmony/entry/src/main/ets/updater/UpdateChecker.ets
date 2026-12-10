import { http } from '@kit.NetworkKit';
import { common } from '@kit.AbilityKit';
import { ServerStore } from '../store/ServerStore';

/** 服务端更新元数据；商店链接与直链任一安全可用即可。 */
interface ReleaseInfo {
  has_update?: boolean;
  latest_version?: string;
  version?: string;
  version_name?: string;
  store_url?: string;
  download_url?: string;
  url?: string;
  notes?: string;
  update?: ReleaseInfo;
  release?: ReleaseInfo;
  data?: ReleaseInfo;
  platforms?: Record<string, ReleaseInfo>;
}

interface HttpResult {
  code: number;
  result: string;
}

/** 只检查更新元数据，不在原生侧下载或静默安装签名包。 */
export class UpdateChecker {
  private static readonly MAX_RESPONSE = 1024 * 1024;
  private active = false;
  private latest: ReleaseInfo | undefined;

  constructor(
    private context: common.Context,
    private store: ServerStore,
    private emit: (type: string, payload: string) => void,
    private open: (url: string) => void
  ) {}

  check(currentVersion: string, serverOverride?: string): string {
    if (this.active) {
      return 'checking';
    }
    this.active = true;
    this.latest = undefined;
    this.emitEvent('shell-update', { status: 'checking' });
    const server = ServerStore.normalizeUrl(serverOverride || '') || this.store.current().url;
    const endpoint = server + '/api/client/releases?platform=harmony&current_version=' +
      encodeURIComponent(currentVersion);
    this.fetch(endpoint).then((text: string) => {
      const parsed = JSON.parse(text) as ReleaseInfo;
      const nodes = this.releaseNodes(parsed);
      const version = this.firstVersion(nodes);
      if (!version) {
        throw new Error('更新元数据缺少版本号');
      }
      if (!UpdateChecker.isNewer(version, currentVersion)) {
        this.emitEvent('shell-update', {
          status: 'up-to-date',
          available: false,
          has_update: false,
          version
        });
        return;
      }
      const storeUrl = this.firstStoreUrl(nodes);
      const downloadUrl = this.firstDownloadUrl(nodes);
      const safeStoreUrl = UpdateChecker.safeExternalUrl(storeUrl) ? storeUrl : '';
      const safeDownloadUrl = UpdateChecker.safeExternalUrl(downloadUrl) ? downloadUrl : '';
      if (!safeStoreUrl && !safeDownloadUrl) {
        throw new Error('更新元数据缺少安全商店或下载链接');
      }
      const notes = this.firstNotes(nodes).slice(0, 4000);
      this.latest = {
        version,
        store_url: safeStoreUrl,
        url: safeDownloadUrl,
        notes
      };
      this.emitEvent('shell-update', {
        status: 'ready',
        available: true,
        has_update: true,
        version,
        latest_version: version,
        store_url: safeStoreUrl,
        url: safeDownloadUrl,
        notes
      });
    }).catch((error: Error) => {
      this.emitEvent('shell-update', {
        status: 'error',
        message: (error.message || 'network_error').slice(0, 200)
      });
    }).finally(() => {
      this.active = false;
    });
    return 'checking';
  }

  install(rawPayload: string): void {
    let payload: Record<string, string> = {};
    if (rawPayload) {
      const parsed = JSON.parse(rawPayload) as Record<string, string>;
      payload = typeof parsed === 'object' && parsed ? parsed : {};
    }
    const latest = this.latest;
    const candidates = [
      payload.store_url,
      payload.url,
      latest ? latest.store_url : '',
      latest ? latest.url : ''
    ];
    let destination = '';
    for (const candidate of candidates) {
      if (candidate && UpdateChecker.safeExternalUrl(candidate)) {
        destination = candidate;
        break;
      }
    }
    if (!destination) {
      const hasCandidate = !!latest || !!payload.store_url || !!payload.url;
      throw new Error(hasCandidate ? 'unsupported_url' : 'update_not_ready');
    }
    this.open(destination);
    this.emitEvent('shell-update', { status: 'installer-opened', store_url: destination });
  }

  private releaseNodes(parsed: ReleaseInfo): ReleaseInfo[] {
    const nodes: ReleaseInfo[] = [];
    const platform = parsed.platforms ? parsed.platforms.harmony : undefined;
    if (platform) {
      nodes.push(platform);
    }
    if (parsed.update) {
      nodes.push(parsed.update);
    }
    if (parsed.release) {
      nodes.push(parsed.release);
    }
    if (parsed.data) {
      nodes.push(parsed.data);
    }
    nodes.push(parsed);
    return nodes;
  }

  private firstVersion(nodes: ReleaseInfo[]): string {
    for (const node of nodes) {
      const value = (node.version || node.latest_version || node.version_name || '').trim();
      if (value) {
        return value;
      }
    }
    return '';
  }

  private firstStoreUrl(nodes: ReleaseInfo[]): string {
    for (const node of nodes) {
      const value = (node.store_url || '').trim();
      if (value) {
        return value;
      }
    }
    return '';
  }

  private firstDownloadUrl(nodes: ReleaseInfo[]): string {
    for (const node of nodes) {
      const value = (node.download_url || node.url || '').trim();
      if (value) {
        return value;
      }
    }
    return '';
  }

  private firstNotes(nodes: ReleaseInfo[]): string {
    for (const node of nodes) {
      if (typeof node.notes === 'string' && node.notes.trim()) {
        return node.notes.trim();
      }
    }
    return '';
  }

  private fetch(endpoint: string): Promise<string> {
    return new Promise<string>((resolve: (value: string) => void, reject: (reason: Error) => void) => {
      const request = http.createHttp();
      request.request(endpoint, {
        method: http.RequestMethod.GET,
        connectTimeout: 12000,
        readTimeout: 20000,
        header: { Accept: 'application/json' },
        expectDataType: http.HttpDataType.STRING
      }, (error: BusinessError, result: HttpResult) => {
        request.destroy();
        if (error || result.code < 200 || result.code >= 300) {
          reject(new Error('http_' + (error ? error.code : result.code)));
          return;
        }
        if (!result.result || result.result.length > UpdateChecker.MAX_RESPONSE) {
          reject(new Error('metadata_too_large'));
          return;
        }
        resolve(result.result);
      });
    });
  }

  static safeExternalUrl(raw: string): boolean {
    try {
      const url = new URL(raw || '');
      if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
        return false;
      }
      // 更新只打开公网商店或分发页，拒绝内网、回环与链路本地地址。
      const host = url.hostname.toLowerCase();
      if (host === 'localhost' || host === '::1' || host === '[::1]' || host === '0.0.0.0' ||
        /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
        /^169\.254\./.test(host) || /^172\.(1[6-9]|2[0-9]|3[01])\./.test(host) ||
        /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(host)) {
        return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  private emitEvent(type: string, payload: Record<string, string | boolean>): void {
    this.emit(type, JSON.stringify(payload));
  }

  private static isNewer(next: string, current: string): boolean {
    const left = next.match(/\d+/g) || [];
    const right = current.match(/\d+/g) || [];
    const count = Math.max(left.length, right.length);
    for (let index = 0; index < count; index++) {
      const a = Number(left[index] || '0');
      const b = Number(right[index] || '0');
      if (a !== b) {
        return a > b;
      }
    }
    return false;
  }
}
