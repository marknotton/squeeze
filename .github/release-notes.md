Batch compressor for images, videos and GIFs on macOS.

## Download

- **Squeeze_x.y.z_aarch64.dmg**: open it and drag Squeeze into Applications.
- **Squeeze_x.y.z_aarch64.app.zip**: the same app, zipped, if you'd rather skip the disk image.

Apple Silicon Macs (M1 or later) only. Intel Macs aren't supported yet.

## First launch (the app isn't notarised yet)

Squeeze is signed ad hoc but not notarised by Apple, so the first time you open it macOS will say it "can't verify" Squeeze. To open it anyway:

1. Open Squeeze once and click **Done** on the warning.
2. Go to **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to the Squeeze message.
3. Open Squeeze again and confirm.

On macOS 14 or earlier you can instead right-click (or Control-click) **Squeeze** in Applications and choose **Open**.

If macOS says Squeeze "is damaged", or you'd rather skip all that, clear the download quarantine flag in Terminal:

```sh
xattr -cr /Applications/Squeeze.app
```

You only need to do this once.
