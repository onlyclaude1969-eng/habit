package com.onlyclaude.habit;

import android.content.Intent;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;

// Receives text shared from other apps ("Teilen -> Habit") and hands it to the web app.
@CapacitorPlugin(name = "ShareIn")
public class ShareInPlugin extends Plugin {
    private static ShareInPlugin instance;
    private static String pending;

    @Override
    public void load() {
        instance = this;
        if (pending != null) { send(pending); pending = null; }
    }

    private void send(String text) {
        JSObject o = new JSObject();
        o.put("text", text);
        notifyListeners("shared", o, true);
    }

    public static void receive(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        String type = intent.getType();
        if (type == null || !type.startsWith("text/")) return;
        String t = intent.getStringExtra(Intent.EXTRA_TEXT);
        String s = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        String v = t;
        if (s != null && t != null && !t.contains(s)) v = s + "\n" + t;
        else if (t == null) v = s;
        if (v == null) return;
        intent.setAction(Intent.ACTION_MAIN); // handle only once
        if (instance != null) instance.send(v); else pending = v;
    }
}
