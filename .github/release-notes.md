Batch compressor for images, videos and GIFs on macOS.

## Download

- **Squeeze_x.y.z_aarch64.dmg**: open it and drag Squeeze into Applications.
- **Squeeze_x.y.z_aarch64.app.zip**: the same app, zipped, if you'd rather skip the disk image.

Apple Silicon Macs (M1 or later) only. Intel Macs aren't supported yet.

## First launch (the app isn't signed yet)

Squeeze isn't signed or notarised by Apple, so macOS will say it "can't be opened" or "is damaged" the first time. It isn't damaged. To open it, do one of these:

- In Finder, right-click (or Control-click) **Squeeze** in Applications, choose **Open**, then **Open** again. On macOS 15 or later, if there's no Open button, go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
- Or in Terminal, clear the quarantine flag:

  ```sh
  xattr -cr /Applications/Squeeze.app
  ```

You only need to do this once.
