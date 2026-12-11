import { Menu, Tray, nativeImage } from 'electron';

/**
 * The tray (menu bar on macOS) icon shown while Settings → Close to tray is on. Closing the
 * window then hides it instead of quitting; the icon brings the window back or quits the app.
 */
export class AppTray {
  private tray: Tray | null = null;

  constructor(
    private readonly opts: {
      iconPath: string;
      onShow: () => void;
      onQuit: () => void;
    }
  ) {}

  get active(): boolean {
    return this.tray !== null && !this.tray.isDestroyed();
  }

  sync(enabled: boolean): void {
    if (enabled && !this.active) this.create();
    else if (!enabled) this.destroy();
  }

  destroy(): void {
    if (this.tray && !this.tray.isDestroyed()) this.tray.destroy();
    this.tray = null;
  }

  private create(): void {
    try {
      const size = process.platform === 'darwin' ? 18 : 22;
      const image = nativeImage
        .createFromPath(this.opts.iconPath)
        .resize({ width: size, height: size, quality: 'best' });
      const tray = new Tray(image);
      tray.setToolTip('Superharness');
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: 'Show Superharness', click: () => this.opts.onShow() },
          { type: 'separator' },
          { label: 'Quit Superharness', click: () => this.opts.onQuit() },
        ])
      );
      // Where the platform reports a plain click (Windows, most Linux trays), it opens the window.
      tray.on('click', () => this.opts.onShow());
      this.tray = tray;
    } catch (err) {
      console.error('[tray] could not create the tray icon', err);
      this.tray = null;
    }
  }
}
