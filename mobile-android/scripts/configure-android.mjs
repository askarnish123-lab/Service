import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const androidDir = path.join(root, 'android');
const manifestPath = path.join(androidDir, 'app/src/main/AndroidManifest.xml');

// 1. Inject required Android permissions (Camera, Notifications, Network, Vibrate)
if (fs.existsSync(manifestPath)) {
  let xml = fs.readFileSync(manifestPath, 'utf8');
  const perms = [
    '<uses-permission android:name="android.permission.INTERNET" />',
    '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />',
    '<uses-permission android:name="android.permission.CAMERA" />',
    '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />',
    '<uses-permission android:name="android.permission.VIBRATE" />',
    '<uses-feature android:name="android.hardware.camera" android:required="false" />'
  ];
  for (const p of perms) {
    if (!xml.includes(p)) {
      xml = xml.replace('<application', `    ${p}\n\n    <application`);
    }
  }
  fs.writeFileSync(manifestPath, xml, 'utf8');
  console.log('Updated AndroidManifest.xml with Camera & Notification permissions');
}

// 2. Patch MainActivity.java so WebView grants rear camera & back-button navigation cleanly
const mainActivityPath = path.join(
  androidDir,
  'app/src/main/java/com/jyothiinfotech/service/MainActivity.java'
);
if (fs.existsSync(mainActivityPath)) {
  const javaCode = `package com.jyothiinfotech.service;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {
    private static final int REQ_PERMS = 1001;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestRuntimePermissions();
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().setWebChromeClient(new WebChromeClient() {
                @Override
                public void onPermissionRequest(final PermissionRequest request) {
                    runOnUiThread(() -> request.grant(request.getResources()));
                }
            });
        }
    }

    private void requestRuntimePermissions() {
        List<String> needed = new ArrayList<>();
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.CAMERA);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!needed.isEmpty()) {
            ActivityCompat.requestPermissions(this, needed.toArray(new String[0]), REQ_PERMS);
        }
    }
}
`;
  fs.writeFileSync(mainActivityPath, javaCode, 'utf8');
  console.log('Patched MainActivity.java for native Camera & Notification runtime permissions');
}

// 3. Copy custom JI app icons into Android mipmap folders
const resDir = path.join(androidDir, 'app/src/main/res');
const iconSrc = path.join(root, 'assets/icon-512.png');
if (fs.existsSync(iconSrc) && fs.existsSync(resDir)) {
  const mipmaps = ['mipmap-mdpi', 'mipmap-hdpi', 'mipmap-xhdpi', 'mipmap-xxhdpi', 'mipmap-xxxhdpi'];
  for (const dir of mipmaps) {
    const targetDir = path.join(resDir, dir);
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(iconSrc, path.join(targetDir, 'ic_launcher.png'));
    fs.copyFileSync(iconSrc, path.join(targetDir, 'ic_launcher_round.png'));
    fs.copyFileSync(iconSrc, path.join(targetDir, 'ic_launcher_foreground.png'));
  }
  console.log('Installed custom JI launcher icons across all Android densities');
}

// 4. Copy google-services.json if present (for Firebase Cloud Messaging lock-screen push)
const gsSrc = path.join(root, 'google-services.json');
const gsDest = path.join(androidDir, 'app/google-services.json');
if (fs.existsSync(gsSrc)) {
  fs.copyFileSync(gsSrc, gsDest);
  console.log('Copied google-services.json for FCM Push Notifications');
} else {
  console.log('No google-services.json found (optional — APK will still build cleanly).');
}
