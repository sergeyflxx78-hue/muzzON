package app.muzzonaudio.player;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    public MainActivity() {
        // Локальный плагин обновления приложения (скачать APK + установщик)
        registerPlugin(AppUpdaterPlugin.class);
    }
}
