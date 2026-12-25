package com.lucov2016.ocularlab;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(EyeBrowserPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
