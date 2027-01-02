package io.github.dockrescue;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.webkit.JavascriptInterface;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/** Thin USB layer for the page. All dock knowledge lives in web/js. One worker thread, strict order. */
final class UsbBridge {
    private static final String PERMISSION = "io.github.dockrescue.USB_PERMISSION";
    private final MainActivity activity;
    private final UsbManager usb;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Map<Integer, Object[]> open = new HashMap<Integer, Object[]>();
    private int nextHandle = 1;

    UsbBridge(MainActivity activity) {
        this.activity = activity;
        this.usb = (UsbManager) activity.getSystemService(Context.USB_SERVICE);
    }

    void shutdown() { worker.shutdown(); }

    @JavascriptInterface
    public void call(final int id, final String op, final String args) {
        worker.execute(new Runnable() {
            @Override public void run() {
                boolean ok = true;
                String value;
                try { value = handle(op, new JSONArray(args)); }
                catch (Exception e) { ok = false; value = e.getMessage() == null ? e.toString() : e.getMessage(); }
                activity.answer("window.__docktor(" + id + "," + ok + "," + JSONObject.quote(value) + ")");
            }
        });
    }

    @JavascriptInterface
    public void writing(boolean on) { activity.setWriting(on); }

    @JavascriptInterface
    public void save(String name, String data) throws IOException { activity.save(name, unhex(data)); }

    private static boolean known(UsbDevice d) {
        int v = d.getVendorId(), p = d.getProductId();
        return v == 0x17ef && (p == 0x3060 || p == 0x3063) || v == 0x04b4 && (p == 0x5218 || p == 0x00fa);
    }

    private String handle(String op, JSONArray a) throws Exception {
        if (op.equals("list")) {
            JSONArray out = new JSONArray();
            for (UsbDevice d : usb.getDeviceList().values()) if (known(d)) out.put(new JSONObject().put("vid", d.getVendorId()).put("pid", d.getProductId()));
            return out.toString();
        }
        if (op.equals("open")) return openDevice(a.getInt(0), a.getInt(1));
        Object[] entry = open.get(a.getInt(0));
        if (entry == null) throw new IOException("Gerät ist nicht geöffnet.");
        UsbDevice dev = (UsbDevice) entry[0];
        UsbDeviceConnection con = (UsbDeviceConnection) entry[1];
        if (op.equals("close")) { open.remove(a.getInt(0)); con.close(); return ""; }
        if (op.equals("claim")) {
            for (int i = 0; i < dev.getInterfaceCount(); i++) {
                if (dev.getInterface(i).getId() == a.getInt(1)) {
                    // force detaches Android's own HID driver
                    if (!con.claimInterface(dev.getInterface(i), true)) throw new IOException("Android gibt die USB-Schnittstelle nicht frei.");
                    return "";
                }
            }
            throw new IOException("USB-Schnittstelle fehlt.");
        }
        if (op.equals("clear")) {
            // Android has no clearHalt(). setInterface() restarts the packet toggles on the phone's side, but the
            // bridge keeps its own: afterwards every second packet was dropped as a repeat (seen on a real dock).
            // CLEAR_FEATURE(ENDPOINT_HALT) restarts them in the bridge, so both sides begin at DATA0 again.
            for (int i = 0; i < dev.getInterfaceCount(); i++) {
                UsbInterface itf = dev.getInterface(i);
                if (itf.getId() != a.getInt(1) || !con.setInterface(itf)) continue;
                // All of them before any complaint: one left out would stay out of step.
                String failed = "";
                for (int e = 0; e < itf.getEndpointCount(); e++) {
                    int addr = itf.getEndpoint(e).getAddress();
                    if (con.controlTransfer(0x02, 1, 0, addr, null, 0, 1000) < 0) failed += " 0x" + Integer.toHexString(addr);
                }
                if (failed.length() > 0) throw new IOException("USB-Kanal ließ sich nicht zurücksetzen:" + failed);
                return "";
            }
            throw new IOException("USB-Schnittstelle ließ sich nicht zurücksetzen.");
        }
        if (op.equals("ctrlIn")) {
            byte[] buf = new byte[a.getInt(5)];
            return hex(buf, check(con.controlTransfer(a.getInt(1), a.getInt(2), a.getInt(3), a.getInt(4), buf, buf.length, a.getInt(6))));
        }
        if (op.equals("ctrlOut")) {
            byte[] buf = unhex(a.getString(5));
            // The bridge commands 0xC6/0xC7 announce a length in wIndex and carry no data.
            return full(con.controlTransfer(a.getInt(1), a.getInt(2), a.getInt(3), a.getInt(4), buf, buf.length, a.getInt(6)), buf.length);
        }
        UsbEndpoint ep = endpoint(dev, a.getInt(1));
        if (op.equals("bulkOut")) {
            byte[] buf = unhex(a.getString(2));
            return full(con.bulkTransfer(ep, buf, buf.length, a.getInt(3)), buf.length);
        }
        if (op.equals("bulkIn")) {
            byte[] buf = new byte[a.getInt(2)];
            return hex(buf, check(con.bulkTransfer(ep, buf, buf.length, a.getInt(3))));
        }
        throw new IOException("Unbekannter Aufruf " + op);
    }

    private static int check(int n) throws IOException {
        if (n < 0) throw new IOException("USB-Übertragung fehlgeschlagen.");
        return n;
    }

    private static String full(int n, int want) throws IOException {
        if (check(n) != want) throw new IOException("USB-Übertragung unvollständig.");
        return "";
    }

    private String openDevice(int vid, int pid) throws Exception {
        UsbDevice dev = null;
        for (UsbDevice d : usb.getDeviceList().values()) if (known(d) && d.getVendorId() == vid && d.getProductId() == pid) dev = d;
        if (dev == null) throw new IOException(String.format("USB-Gerät %04x:%04x ist nicht angeschlossen.", vid, pid));
        if (!usb.hasPermission(dev)) askPermission(dev);
        if (!usb.hasPermission(dev)) throw new IOException("Ohne USB-Zugriff geht es nicht. Bitte im Android-Dialog OK wählen.");
        UsbDeviceConnection con = usb.openDevice(dev);
        if (con == null) throw new IOException("Android konnte das USB-Gerät nicht öffnen.");
        byte[] raw = con.getRawDescriptors();
        JSONArray interfaces = new JSONArray();
        for (int i = 0; i < dev.getInterfaceCount(); i++) {
            UsbInterface itf = dev.getInterface(i);
            JSONArray eps = new JSONArray();
            for (int e = 0; e < itf.getEndpointCount(); e++) {
                UsbEndpoint ep = itf.getEndpoint(e);
                eps.put(new JSONObject().put("addr", ep.getAddress()).put("type", ep.getType()));
            }
            interfaces.put(new JSONObject().put("num", itf.getId()).put("cls", itf.getInterfaceClass()).put("eps", eps));
        }
        int handle = nextHandle++;
        open.put(handle, new Object[] {dev, con});
        int bcd = raw != null && raw.length >= 14 ? (raw[12] & 255) | (raw[13] & 255) << 8 : 0;
        return new JSONObject().put("handle", handle).put("bcdDevice", bcd).put("interfaces", interfaces).toString();
    }

    private void askPermission(UsbDevice dev) throws Exception {
        final CountDownLatch done = new CountDownLatch(1);
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context c, Intent i) { done.countDown(); }
        };
        IntentFilter filter = new IntentFilter(PERMISSION);
        if (Build.VERSION.SDK_INT >= 33) {
            // 4 = RECEIVER_NOT_EXPORTED; by reflection so that an old android.jar is enough to build
            Context.class.getMethod("registerReceiver", BroadcastReceiver.class, IntentFilter.class, int.class).invoke(activity, receiver, filter, 4);
        } else {
            activity.registerReceiver(receiver, filter);
        }
        try {
            int flags = Build.VERSION.SDK_INT >= 31 ? 1 << 25 : 0; // FLAG_MUTABLE: the system adds the result
            usb.requestPermission(dev, PendingIntent.getBroadcast(activity, 0, new Intent(PERMISSION).setPackage(activity.getPackageName()), flags));
            done.await(60, TimeUnit.SECONDS);
        } finally {
            activity.unregisterReceiver(receiver);
        }
    }

    private static UsbEndpoint endpoint(UsbDevice dev, int addr) throws IOException {
        for (int i = 0; i < dev.getInterfaceCount(); i++)
            for (int e = 0; e < dev.getInterface(i).getEndpointCount(); e++)
                if (dev.getInterface(i).getEndpoint(e).getAddress() == addr) return dev.getInterface(i).getEndpoint(e);
        throw new IOException("USB-Endpunkt fehlt.");
    }

    static String hex(byte[] b, int n) {
        StringBuilder s = new StringBuilder(n * 2);
        for (int i = 0; i < n; i++) s.append(Character.forDigit(b[i] >> 4 & 15, 16)).append(Character.forDigit(b[i] & 15, 16));
        return s.toString();
    }

    static byte[] unhex(String s) {
        byte[] b = new byte[s.length() / 2];
        for (int i = 0; i < b.length; i++) b[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2), 16);
        return b;
    }
}
