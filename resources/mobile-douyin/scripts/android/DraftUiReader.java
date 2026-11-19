import java.io.*;
import java.lang.reflect.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** Read-only shell UI reader. No network listener or input methods. */
public final class DraftUiReader {
    private static final String PACKAGE = "com.ss.android.ugc.aweme";
    private static Object automation;
    private static Thread thread;
    private static int nodes;

    private static Object call(Object target, String name, Object... args) throws Exception {
        for (Method method : target.getClass().getMethods()) {
            if (!method.getName().equals(name) || method.getParameterCount() != args.length) continue;
            try { return method.invoke(target, args); }
            catch (IllegalArgumentException incompatibleOverload) { continue; }
        }
        throw new NoSuchMethodException(name);
    }

    private static String escape(Object value) {
        if (value == null) return "";
        return value.toString().replace("&","&amp;").replace("\"","&quot;")
            .replace("<","&lt;").replace(">","&gt;").replace("\n","&#10;").replace("\r","&#13;");
    }

    private static void attribute(StringBuilder out, String name, Object value) {
        out.append(' ').append(name).append("=\"").append(escape(value)).append('"');
    }

    private static void dumpNode(Object node, StringBuilder out, int depth) throws Exception {
        if (depth > 60 || ++nodes > 5000) throw new IllegalStateException("UI hierarchy exceeds bounded size");
        out.append("<node");
        attribute(out,"text",call(node,"getText"));
        attribute(out,"content-desc",call(node,"getContentDescription"));
        attribute(out,"hint",call(node,"getHintText"));
        attribute(out,"class",call(node,"getClassName"));
        attribute(out,"package",call(node,"getPackageName"));
        attribute(out,"resource-id",call(node,"getViewIdResourceName"));
        attribute(out,"clickable",call(node,"isClickable"));
        attribute(out,"focused",call(node,"isFocused"));
        attribute(out,"showing-hint",call(node,"isShowingHintText"));
        Object rect = Class.forName("android.graphics.Rect").getConstructor().newInstance();
        call(node,"getBoundsInScreen",rect);
        Class<?> rc = rect.getClass();
        attribute(out,"bounds","["+rc.getField("left").getInt(rect)+","+rc.getField("top").getInt(rect)+
            "]["+rc.getField("right").getInt(rect)+","+rc.getField("bottom").getInt(rect)+"]");
        out.append('>');
        int count = (Integer)call(node,"getChildCount");
        for (int i=0;i<count;i++) {
            Object child = call(node,"getChild",i);
            if (child != null) dumpNode(child,out,depth+1);
        }
        out.append("</node>");
    }

    private static String read() throws Exception {
        call(automation,"clearCache");
        List<?> windows = (List<?>)call(automation,"getWindows");
        Object best = null;
        int score = Integer.MIN_VALUE;
        for (Object window : windows) {
            Object root = call(window,"getRoot");
            if (root == null || !PACKAGE.equals(String.valueOf(call(root,"getPackageName")))) continue;
            int current = (Integer)call(window,"getLayer");
            if ((Boolean)call(window,"isFocused")) current += 100000;
            if (current > score) { score=current; best=root; }
        }
        if (best == null) throw new IllegalStateException("No readable Douyin window");
        nodes=0;
        StringBuilder out=new StringBuilder("<hierarchy>");
        dumpNode(best,out,0);
        return out.append("</hierarchy>").toString();
    }

    public static void main(String[] args) throws Exception {
        try {
            System.out.println("STAGE bootstrap");System.out.flush();
            Class.forName("android.os.Looper").getMethod("prepareMainLooper").invoke(null);
            Class.forName("com.genymobile.scrcpy.Workarounds").getMethod("apply").invoke(null);
            System.out.println("STAGE handler");System.out.flush();
            thread=(Thread)Class.forName("android.os.HandlerThread").getConstructor(String.class).newInstance("DraftUiReader");
            thread.start();
            Object looper=call(thread,"getLooper");
            Object connection=Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
            automation=Class.forName("android.app.UiAutomation").getConstructor(
                Class.forName("android.os.Looper"),Class.forName("android.app.IUiAutomationConnection")).newInstance(looper,connection);
            System.out.println("STAGE connect");System.out.flush();
            call(automation,"connect",1); // Keep existing accessibility services enabled.
            System.out.println("STAGE connected");System.out.flush();
            Object info=call(automation,"getServiceInfo");
            Field flags=info.getClass().getField("flags");
            flags.setInt(info,flags.getInt(info)|64|16|2); // Interactive windows, IDs, all relevant views.
            call(automation,"setServiceInfo",info);
            System.out.println("READY");System.out.flush();
            BufferedReader input=new BufferedReader(new InputStreamReader(System.in,StandardCharsets.UTF_8));
            for (String request;(request=input.readLine())!=null;) {
                if (request.equals("EXIT")) break;
                if (!request.matches("DUMP [a-z0-9-]+")) throw new IllegalArgumentException("Invalid read request");
                String id=request.substring(5);
                try {
                    String result=Base64.getEncoder().encodeToString(read().getBytes(StandardCharsets.UTF_8));
                    System.out.println("XML "+id+" "+result);
                } catch (Exception error) {
                    Throwable cause=error instanceof InvocationTargetException ? ((InvocationTargetException)error).getCause() : error;
                    System.out.println("ERR "+id+" "+Base64.getEncoder().encodeToString(cause.toString().getBytes(StandardCharsets.UTF_8)));
                }
                System.out.flush();
            }
        } finally {
            if (automation!=null) { try { call(automation,"disconnect"); } catch(Exception ignored) {} }
            if (thread!=null) { try { call(thread,"quitSafely"); } catch(Exception ignored) {} }
        }
    }
}
