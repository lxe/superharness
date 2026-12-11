import path from 'node:path';
import { Menu, Tray, nativeImage } from 'electron';

/**
 * The tray (menu bar on macOS) icon shown while Settings → Close to tray is on. Closing the
 * window then hides it instead of quitting; the icon brings the window back or quits the app.
 */
export class AppTray {
  private tray: Tray | null = null;

  constructor(
    private readonly opts: {
      resourcesDir: string;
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
      // Just the mark on a transparent background. macOS gets a template image (black + alpha,
      // with an @2x file beside it) so the menu bar tints it for light and dark.
      let image: Electron.NativeImage;
      if (process.platform === 'darwin') {
        image = nativeImage.createFromPath(path.join(this.opts.resourcesDir, 'trayTemplate.png'));
        image.setTemplateImage(true);
      } else {
        image = nativeImage
          .createFromPath(path.join(this.opts.resourcesDir, 'tray.png'))
          .resize({ width: 22, height: 22, quality: 'best' });
      }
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
