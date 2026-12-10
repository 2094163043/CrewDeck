import { ServerStore, ServerProfile } from '../store/ServerStore';

/** 原生添加服务器页，保存后通过 AppStorage 交给主页切换。 */
@Entry
@Component
struct AddServer {
  @State name: string = '';
  @State url: string = '';
  @State error: string = '';

  build() {
    Column({ space: 18 }) {
      Text('添加服务器')
        .fontSize(26)
        .fontWeight(FontWeight.Bold)
        .width('100%')
        .padding({ top: 20, bottom: 8 })

      TextInput({ placeholder: '显示名称', text: this.name })
        .width('100%')
        .height(52)
        .maxLength(60)
        .backgroundColor($r('app.color.shell_input'))
        .padding({ left: 14, right: 14 })
        .onChange((value: string) => {
          this.name = value;
        })

      TextInput({ placeholder: 'https://服务器地址', text: this.url })
        .width('100%')
        .height(52)
        .maxLength(300)
        .inputType(InputType.NORMAL)
        .enterKeyType(EnterKeyType.DONE)
        .onSubmit(() => this.save())
        .backgroundColor($r('app.color.shell_input'))
        .padding({ left: 14, right: 14 })
        .onChange((value: string) => {
          this.url = value;
        })

      if (this.error.length > 0) {
        Text(this.error)
          .fontSize(13)
          .fontColor($r('app.color.shell_danger'))
          .width('100%')
      }

      Text('普通服务器请使用 HTTPS；本机与 Tailnet 地址可使用 HTTP。原生只保存地址，不保存凭据。')
        .fontSize(13)
        .fontColor($r('app.color.shell_secondary_text'))
        .width('100%')

      Button('保存并连接')
        .width('100%')
        .height(48)
        .onClick(() => this.save())

      Button('取消')
        .width('100%')
        .height(48)
        .onClick(() => router.back())
    }
    .width('100%')
    .height('100%')
    .padding(20)
    .backgroundColor($r('app.color.shell_background'))
  }

  private save(): void {
    const normalized = ServerStore.normalizeUrl(this.url);
    if (!normalized) {
      this.error = '请输入 HTTPS 地址，或本机/Tailnet 的 HTTP 调试地址。';
      return;
    }
    const profile: ServerProfile = {
      id: 'added-' + Date.now().toString(36),
      name: this.name.trim().slice(0, 60) || ServerStore.defaultName(normalized),
      url: normalized
    };
    AppStorage.setOrCreate<ServerProfile>('tailaiAddedServer', profile);
    router.back();
  }
}
