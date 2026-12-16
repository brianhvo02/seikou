/*
 * Original code for Seikou: asks HotSpot, as a black box, whether it accepts each class file of the verifier's
 * corpus, and which error it throws when it does not. No JVM's source was read for it.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Two modes, both run as {@code java -Xverify:all}:
 *
 * <p>{@code Oracle <corpus dir>}: reads {@code <corpus dir>/../cases.json} (one case per line, as
 * scripts/make-verify-corpus.ts writes it) and, for each case, defines the case's class and the classes it needs in a
 * fresh class loader (whose parent is the bootstrap loader), links the class, calls the case's public static method
 * with default arguments (0, false, null) and prints {@code id<TAB>verdict}: the class name of the first
 * {@code LinkageError} thrown, or {@code accept}. Anything else a method throws counts as {@code accept}: the method
 * was let run.
 *
 * <p>{@code Oracle --library <JDK classes jar> <jar>...}: links every class of the jars with the bootstrap loader and
 * prints {@code refused<TAB>name<TAB>error class} for each one whose linking throws a {@code LinkageError}, then
 * {@code accepted<TAB>count}. The first jar's classes are the JDK's own, resolved from the JDK's jars; a class of
 * another jar that the boot path resolves to a different file (a class of the same name earlier on the path) cannot be
 * linked in this JVM and is printed as {@code shadowed<TAB>name}.
 */
public final class Oracle {
    private Oracle() {}

    /** Defines the classes of one case, by name, and nothing else. */
    private static final class CaseLoader extends ClassLoader {
        private final Map<String, byte[]> bytes;

        CaseLoader(Map<String, byte[]> bytes) {
            super(null);
            this.bytes = bytes;
        }

        @Override
        protected Class<?> findClass(String name) throws ClassNotFoundException {
            byte[] b = bytes.get(name);
            if (b == null) throw new ClassNotFoundException(name);
            return defineClass(name, b, 0, b.length);
        }

        /**
         * Defines the class file kept under `name` without asking anything for the name first, and without giving
         * the name: the JDK's own Java code refuses a name it will not have (NoClassDefFoundError, whatever the
         * bytes are) before the VM reads a byte, and with no name given it is the VM that judges the class file.
         */
        Class<?> define(String name) throws ClassNotFoundException {
            byte[] b = bytes.get(name);
            if (b == null) throw new ClassNotFoundException(name);
            return defineClass(null, b, 0, b.length);
        }
    }

    public static void main(String[] args) throws Exception {
        if (args.length >= 1 && args[0].equals("--library")) {
            library(args);
            return;
        }
        if (args.length != 1) throw new IllegalArgumentException("usage: Oracle <corpus dir> | Oracle --library <jar>...");
        Path dir = Paths.get(args[0]);
        Pattern field = Pattern.compile("\"(id|file|method)\":\"([^\"]*)\"");
        Pattern needs = Pattern.compile("\"needs\":\\[([^\\]]*)\\]");
        for (String line : Files.readAllLines(dir.resolveSibling("cases.json"), StandardCharsets.UTF_8)) {
            line = line.trim();
            if (!line.startsWith("{")) continue;
            Map<String, String> c = new HashMap<>();
            Matcher m = field.matcher(line);
            while (m.find()) c.put(m.group(1), m.group(2));
            List<String> files = new ArrayList<>();
            files.add(c.get("file"));
            Matcher n = needs.matcher(line);
            if (n.find()) for (String f : n.group(1).split(",")) files.add(f.trim().replace("\"", ""));
            System.out.println(c.get("id") + "\t" + verdict(dir, files, c.get("method")));
        }
    }

    /** The verdict on one case: its first file is the case's class. */
    private static String verdict(Path dir, List<String> files, String method) throws Exception {
        Map<String, byte[]> bytes = new HashMap<>();
        String main = null;
        for (String f : files) {
            byte[] b = Files.readAllBytes(dir.resolve(f));
            String name = className(b);
            bytes.put(name, b);
            if (main == null) main = name;
        }
        try {
            // a name that is an array type's descriptor is never asked of a loader (Class.forName answers the array
            // type itself), so a class file that claims one is defined directly, with no name given: the verdict is
            // what the VM throws for the bytes
            Class<?> c = main.startsWith("[") ? new CaseLoader(bytes).define(main) : Class.forName(main, false, new CaseLoader(bytes));
            Method run = null;
            for (Method m : c.getDeclaredMethods()) { // links the class
                if (m.getName().equals(method)) run = m;
            }
            if (run == null || !Modifier.isStatic(run.getModifiers())) throw new IllegalStateException("no static " + method + " in " + main);
            Class<?>[] types = run.getParameterTypes();
            Object[] values = new Object[types.length];
            for (int i = 0; i < types.length; i++) values[i] = defaultValue(types[i]);
            try {
                run.invoke(null, values);
            } catch (InvocationTargetException e) {
                Throwable t = e.getCause();
                if (t instanceof LinkageError) return t.getClass().getName();
            }
            return "accept";
        } catch (LinkageError e) {
            return e.getClass().getName();
        }
    }

    private static Object defaultValue(Class<?> t) {
        if (!t.isPrimitive()) return null;
        if (t == boolean.class) return Boolean.FALSE;
        if (t == char.class) return Character.valueOf((char) 0);
        if (t == byte.class) return Byte.valueOf((byte) 0);
        if (t == short.class) return Short.valueOf((short) 0);
        if (t == int.class) return Integer.valueOf(0);
        if (t == long.class) return Long.valueOf(0);
        if (t == float.class) return Float.valueOf(0);
        return Double.valueOf(0);
    }

    /** The binary name of the class a class file defines (its this_class), read from the constant pool (JVMS 4.1, 4.4). */
    static String className(byte[] b) {
        int count = u2(b, 8);
        int p = 10;
        int[] offsets = new int[count];
        for (int i = 1; i < count; i++) {
            offsets[i] = p;
            int tag = b[p] & 0xff;
            p++;
            switch (tag) {
                case 1: p += 2 + u2(b, p); break;
                case 5: case 6: p += 8; i++; break;
                case 7: case 8: case 16: p += 2; break;
                case 15: p += 3; break;
                default: p += 4; break;
            }
        }
        int thisClass = u2(b, p + 2);
        int utf8 = offsets[u2(b, offsets[thisClass] + 1)];
        return new String(b, utf8 + 3, u2(b, utf8 + 1), StandardCharsets.UTF_8).replace('/', '.');
    }

    private static int u2(byte[] b, int p) {
        return ((b[p] & 0xff) << 8) | (b[p + 1] & 0xff);
    }

    private static void library(String[] args) throws Exception {
        // every (class name, jar) pair, ordered by name, then by the jar's place in the arguments
        TreeMap<String, List<Integer>> names = new TreeMap<>();
        for (int i = 1; i < args.length; i++) {
            try (ZipFile z = new ZipFile(args[i])) {
                Enumeration<? extends ZipEntry> e = z.entries();
                while (e.hasMoreElements()) {
                    ZipEntry entry = e.nextElement();
                    if (!entry.getName().endsWith(".class")) continue;
                    try (InputStream in = z.getInputStream(entry)) {
                        ByteArrayOutputStream out = new ByteArrayOutputStream();
                        byte[] buf = new byte[8192];
                        for (int k; (k = in.read(buf)) > 0; ) out.write(buf, 0, k);
                        names.computeIfAbsent(className(out.toByteArray()), k -> new ArrayList<>()).add(i);
                    }
                }
            }
        }
        int accepted = 0;
        for (Map.Entry<String, List<Integer>> e : names.entrySet()) {
            String name = e.getKey();
            for (int jar : e.getValue()) {
                // the first jar holds JDK classes, resolved from the JDK's own jars; any other jar's class must be the one
                // the boot path resolves, or it is shadowed by another of the same name and cannot be linked here
                if (jar != 1) {
                    java.net.URL url = ClassLoader.getSystemResource(name.replace('.', '/') + ".class");
                    String jarPath = Paths.get(args[jar]).toAbsolutePath().toString();
                    if (url == null || !url.getPath().startsWith("file:" + jarPath + "!")) {
                        System.out.println("shadowed\t" + name);
                        continue;
                    }
                }
                try {
                    Class<?> c = Class.forName(name, false, null);
                    // links the class; its fields' types are loaded too, but not its methods' (a library class's
                    // method may name a class this JDK has not, which says nothing of its verification)
                    c.getDeclaredFields();
                    accepted++;
                } catch (LinkageError | ClassNotFoundException x) {
                    System.out.println("refused\t" + name + "\t" + x.getClass().getName());
                }
            }
        }
        System.out.println("accepted\t" + accepted);
    }
}
