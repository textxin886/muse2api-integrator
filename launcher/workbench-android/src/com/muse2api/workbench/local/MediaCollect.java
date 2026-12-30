package com.muse2api.workbench.local;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 媒体候选收集，对照 Python muse_protocol.py 媒体一节简化移植。
 *
 * 协议事实：没有专用生图/生视频端点，成品经普通对话回流，形态包括
 * 事件 payload 内的结构化媒体块（url/path/variants/media_paths/tool result
 * metadata）、display_text 里的 markdown / [image: mime path] 方括号标签 /
 * 裸 daemon 路径，以及 /chat/history 本轮条目。
 * daemon 路径（workspace/...、/fs/raw/...、sandbox://...）归一为工作区
 * 相对路径，后续经 /fs/raw 或 /fs/read 拉字节；http 直链直拉。
 */
final class MediaCollect {
    private MediaCollect() {
    }

    static final String UPLOAD_DIR = "workspace/user/files";

    private static final Map<String, String> EXT_MIME =
            new LinkedHashMap<String, String>();
    private static final Set<String> MEDIA_EXTS = new HashSet<String>();

    static {
        String[][] pairs = {
                {"png", "image/png"}, {"jpg", "image/jpeg"},
                {"jpeg", "image/jpeg"}, {"webp", "image/webp"},
                {"gif", "image/gif"}, {"svg", "image/svg+xml"},
                {"heic", "image/heic"}, {"heif", "image/heif"},
                {"avif", "image/avif"}, {"mp4", "video/mp4"},
                {"m4v", "video/mp4"}, {"webm", "video/webm"},
                {"mov", "video/quicktime"}, {"mp3", "audio/mpeg"},
                {"wav", "audio/wav"}, {"ogg", "audio/ogg"},
                {"m4a", "audio/mp4"}, {"pdf", "application/pdf"},
        };
        for (String[] p : pairs) {
            EXT_MIME.put(p[0], p[1]);
            String kind = p[1].split("/")[0];
            if (kind.equals("image") || kind.equals("video") || kind.equals("audio")) {
                MEDIA_EXTS.add(p[0]);
            }
        }
    }

    static String inferMimeFromExt(String nameOrPath) {
        if (nameOrPath == null) {
            return null;
        }
        String clean = nameOrPath.split("[?#]", 2)[0];
        String last = clean.substring(clean.lastIndexOf('/') + 1);
        int dot = last.lastIndexOf('.');
        if (dot < 0) {
            return null;
        }
        return EXT_MIME.get(last.substring(dot + 1).toLowerCase());
    }

    static String detectMimeFromMagic(byte[] data) {
        if (data == null || data.length == 0) {
            return null;
        }
        if (startsWith(data, new byte[]{(byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A})) {
            return "image/png";
        }
        if (startsWith(data, new byte[]{(byte) 0xFF, (byte) 0xD8, (byte) 0xFF})) {
            return "image/jpeg";
        }
        if (data.length >= 12 && startsWith(data, ascii("RIFF"))
                && regionEquals(data, 8, "WEBP")) {
            return "image/webp";
        }
        if (startsWith(data, ascii("GIF87a")) || startsWith(data, ascii("GIF89a"))) {
            return "image/gif";
        }
        if (data.length >= 12 && regionEquals(data, 4, "ftyp")) {
            return "video/mp4";
        }
        if (startsWith(data, new byte[]{0x1A, 0x45, (byte) 0xDF, (byte) 0xA3})) {
            return "video/webm";
        }
        if (startsWith(data, ascii("ID3"))) {
            return "audio/mpeg";
        }
        if (data.length >= 12 && startsWith(data, ascii("RIFF"))
                && regionEquals(data, 8, "WAVE")) {
            return "audio/wav";
        }
        if (startsWith(data, ascii("%PDF-"))) {
            return "application/pdf";
        }
        return null;
    }

    private static byte[] ascii(String s) {
        return s.getBytes(StandardCharsets.US_ASCII);
    }

    private static boolean startsWith(byte[] data, byte[] prefix) {
        if (data.length < prefix.length) {
            return false;
        }
        for (int i = 0; i < prefix.length; i++) {
            if (data[i] != prefix[i]) {
                return false;
            }
        }
        return true;
    }

    private static boolean regionEquals(byte[] data, int off, String s) {
        byte[] b = ascii(s);
        if (data.length < off + b.length) {
            return false;
        }
        for (int i = 0; i < b.length; i++) {
            if (data[off + i] != b[i]) {
                return false;
            }
        }
        return true;
    }

    /** image/video/audio/file；mime 优先，其次扩展名。 */
    static String classifyKind(String value, String mime, String name) {
        String m = mime == null ? "" : mime.trim().toLowerCase();
        if (m.startsWith("data:")) {
            m = m.substring(5).split(";", 2)[0];
        }
        for (String kind : new String[]{"image", "video", "audio"}) {
            if (m.startsWith(kind + "/")) {
                return kind;
            }
        }
        for (String cand : new String[]{value, name}) {
            String mm = inferMimeFromExt(cand == null ? "" : cand);
            if (mm != null) {
                String k = mm.split("/")[0];
                return (k.equals("image") || k.equals("video") || k.equals("audio"))
                        ? k : "file";
            }
        }
        return "file";
    }

    // ---------- 候选 ----------

    static final class Candidate {
        String kind;       // image|video|audio|file
        String sourceType; // daemon|http|data
        String value;      // daemon 相对路径 / http URL / data URL
        String mime;
        String name;
        String fallbackUrl; // variants.original 等 http 备选

        Candidate(String kind, String sourceType, String value,
                  String mime, String name, String fallbackUrl) {
            this.kind = kind;
            this.sourceType = sourceType;
            this.value = value;
            this.mime = mime;
            this.name = name;
            this.fallbackUrl = fallbackUrl;
        }

        String dedupKey() {
            if ("data".equals(sourceType)) {
                return "data:" + value.length() + ":"
                        + value.substring(0, Math.min(64, value.length()));
            }
            return sourceType + ":" + value;
        }
    }

    /** 任意 daemon 引用归一为工作区相对路径；非法/越界返回 null。 */
    static String normalizeDaemonRelPath(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty() || s.length() > 4096 || s.contains("\\")
                || s.indexOf('\0') >= 0) {
            return null;
        }
        if (s.startsWith("https://") || s.startsWith("http://")) {
            try {
                java.net.URI uri = new java.net.URI(s);
                s = uri.getPath() == null ? "" : uri.getPath();
            } catch (Exception e) {
                return null;
            }
            s = ProxyNet.percentDecode(s);
        } else if (s.startsWith("sandbox://")) {
            s = s.substring("sandbox://".length()).split("[?#]", 2)[0];
        } else {
            s = s.split("[?#]", 2)[0];
        }
        for (String marker : new String[]{"/fs/raw/", "fs/raw/",
                "/media/raw/", "media/raw/"}) {
            int idx = s.indexOf(marker);
            if (idx >= 0) {
                s = s.substring(idx + marker.length());
                break;
            }
        }
        if (s.startsWith("/home/hatch/workspace/")) {
            s = "workspace/" + s.substring("/home/hatch/workspace/".length());
        } else if (s.startsWith("/home/hatch/")) {
            String rest = s.substring("/home/hatch/".length());
            while (rest.startsWith("/")) {
                rest = rest.substring(1);
            }
            s = "workspace/" + rest;
        }
        String rel = s;
        while (rel.startsWith("/")) {
            rel = rel.substring(1);
        }
        if (rel.isEmpty()) {
            return null;
        }
        for (String seg : rel.split("/")) {
            if (seg.isEmpty() || seg.equals(".") || seg.equals("..")) {
                return null;
            }
        }
        return rel;
    }

    static boolean isDaemonRef(String s) {
        return s.startsWith("sandbox://") || s.contains("/fs/raw/")
                || s.contains("/media/raw/") || s.startsWith("/home/hatch/")
                || s.startsWith("workspace/")
                || (s.startsWith("/") && !s.startsWith("//"));
    }

    static boolean isUploadedPath(String path) {
        String rel = normalizeDaemonRelPath(path);
        if (rel == null) {
            rel = path == null ? "" : path.trim();
            while (rel.startsWith("/")) {
                rel = rel.substring(1);
            }
        }
        return rel.toLowerCase().startsWith(UPLOAD_DIR + "/");
    }

    /** 剔除用户自己上传的参考图回显。 */
    static List<Candidate> filterUploaded(List<Candidate> cands,
                                          List<String> uploadedPaths) {
        Set<String> ups = new HashSet<String>();
        if (uploadedPaths != null) {
            for (String p : uploadedPaths) {
                String t = p.trim();
                while (t.startsWith("/")) {
                    t = t.substring(1);
                }
                ups.add(t.toLowerCase());
            }
        }
        List<Candidate> out = new ArrayList<Candidate>();
        for (Candidate c : cands) {
            if ("daemon".equals(c.sourceType)
                    && (isUploadedPath(c.value) || ups.contains(c.value.toLowerCase()))) {
                continue;
            }
            out.add(c);
        }
        return out;
    }

    static final class Bag {
        final List<Candidate> items = new ArrayList<Candidate>();
        private final Map<String, Integer> index = new HashMap<String, Integer>();

        void add(Candidate cand) {
            Integer i = index.get(cand.dedupKey());
            if (i == null) {
                index.put(cand.dedupKey(), items.size());
                items.add(cand);
                return;
            }
            Candidate old = items.get(i.intValue());
            if (old.fallbackUrl == null) {
                old.fallbackUrl = cand.fallbackUrl;
            }
            if (old.mime == null) {
                old.mime = cand.mime;
            }
            if (old.name == null) {
                old.name = cand.name;
            }
            if ("file".equals(old.kind) && !"file".equals(cand.kind)) {
                old.kind = cand.kind;
            }
        }

        void addDaemon(String rawPath, String hintKind, String mime,
                       String name, String fallbackUrl) {
            String rel = normalizeDaemonRelPath(rawPath);
            if (rel == null) {
                return;
            }
            String effMime = mime != null ? mime : inferMimeFromExt(rel);
            String kind = classifyKind(rel, effMime, name);
            if ("file".equals(kind) && hintKind != null) {
                String h = hintKind.toLowerCase();
                if (h.equals("image") || h.equals("media")) {
                    kind = "image";
                } else if (h.equals("video") || h.equals("audio")) {
                    kind = h;
                }
            }
            String effName = name != null ? name
                    : rel.substring(rel.lastIndexOf('/') + 1);
            add(new Candidate(kind, "daemon", rel, effMime,
                    effName.isEmpty() ? null : effName, fallbackUrl));
        }
    }

    // ---------- 文本形态：markdown / 方括号标签 / 裸路径 ----------

    private static final Pattern MD_LINK = Pattern.compile(
            "(!?)\\[([^\\]\\n]*)\\]\\(\\s*<?([^)\\s>]+)>?(?:\\s+\"[^\"]*\")?\\s*\\)");
    private static final Pattern BRACKET = Pattern.compile(
            "\\[([^\\[\\]\\n]{4,})\\](?!\\()");
    private static final Pattern PLAIN_TOKEN = Pattern.compile(
            "[^\\s`\"'()<>\\[\\],;]+");
    private static final Pattern HEX16 = Pattern.compile(
            "^[0-9a-fA-F]{16,}\\.(png|jpe?g|gif|webp|heic|heif|avif|svg|mp4|mov|webm|m4v)$");

    static void collectFromText(String text, Bag bag) {
        if (text == null || text.isEmpty()) {
            return;
        }
        Matcher md = MD_LINK.matcher(text);
        while (md.find()) {
            boolean isImg = "!".equals(md.group(1));
            String label = md.group(2);
            String target = md.group(3).trim();
            if (isDaemonRef(target)) {
                String kind = classifyKind(target, null,
                        label.isEmpty() ? null : label);
                if (isImg || target.contains("/fs/raw/")
                        || target.contains("/media/raw/")
                        || target.startsWith("sandbox://")
                        || !"file".equals(kind)) {
                    bag.addDaemon(target,
                            isImg && "file".equals(kind) ? "image" : null, null,
                            label.isEmpty() ? null : label,
                            target.startsWith("https://") || target.startsWith("http://")
                                    ? target : null);
                }
            } else if (target.startsWith("https://") || target.startsWith("http://")) {
                String kind = classifyKind(target, null, null);
                if (isImg || !"file".equals(kind) || target.contains("media_grant=")) {
                    bag.add(new Candidate(
                            "file".equals(kind) ? "image" : kind, "http", target,
                            inferMimeFromExt(target),
                            label.isEmpty() ? null : label, null));
                }
            }
        }
        Matcher br = BRACKET.matcher(text);
        while (br.find()) {
            collectBracket(br.group(1).trim(), bag);
        }
        Matcher tok = PLAIN_TOKEN.matcher(text);
        while (tok.find()) {
            String t = tok.group();
            if (!(t.startsWith("workspace/") || t.startsWith("/workspace/")
                    || t.startsWith("/home/hatch/") || t.startsWith("sandbox://")
                    || t.startsWith("/fs/raw/") || t.startsWith("/media/raw/"))) {
                continue;
            }
            String clean = t.split("[?#]", 2)[0];
            int dot = clean.lastIndexOf('.');
            String ext = dot >= 0 ? clean.substring(dot + 1).toLowerCase() : "";
            if (!MEDIA_EXTS.contains(ext) || isUploadedPath(t)) {
                continue;
            }
            bag.addDaemon(t, null, null, null, null);
        }
    }

    private static void collectBracket(String inner, Bag bag) {
        String low = inner.toLowerCase();
        String[][] prefixes = {{"image:", "image"}, {"video:", "video"},
                {"audio:", "audio"}, {"file:", null}};
        for (String[] p : prefixes) {
            if (low.startsWith(p[0])) {
                String[] parts = inner.substring(p[0].length()).trim().split("\\s+");
                if (parts.length < 2) {
                    return;
                }
                String mime = parts[0];
                String path = parts[1];
                if (p[1] != null && !mime.toLowerCase().startsWith(p[1] + "/")) {
                    return;
                }
                String kind = p[1] != null ? p[1] : classifyKind(path, mime, null);
                if (path.startsWith("https://") || path.startsWith("http://")) {
                    bag.add(new Candidate(kind, "http", path, mime,
                            path.substring(path.lastIndexOf('/') + 1), null));
                } else {
                    bag.addDaemon(path, kind, mime, null, null);
                }
                return;
            }
        }
        String base = inner.substring(inner.lastIndexOf('/') + 1);
        if (HEX16.matcher(base).matches()) {
            String mime = inferMimeFromExt(inner);
            bag.addDaemon(inner, null, mime != null ? mime : "image/png",
                    null, null);
        }
    }

    /** 去掉回复文本里的媒体占位（markdown daemon 图 / 方括号标签）。 */
    static String stripMediaPlaceholders(String text) {
        if (text == null) {
            return "";
        }
        Matcher md = MD_LINK.matcher(text);
        StringBuffer sb = new StringBuffer();
        while (md.find()) {
            String t = md.group(3);
            boolean drop = "!".equals(md.group(1))
                    && (t.startsWith("sandbox://") || t.startsWith("/fs/raw/")
                    || t.startsWith("/media/raw/") || t.startsWith("workspace/"));
            md.appendReplacement(sb,
                    Matcher.quoteReplacement(drop ? "" : md.group(0)));
        }
        md.appendTail(sb);
        Matcher br = BRACKET.matcher(sb.toString());
        StringBuffer sb2 = new StringBuffer();
        while (br.find()) {
            String inner = br.group(1).trim();
            String low = inner.toLowerCase();
            boolean drop = low.startsWith("image:") || low.startsWith("video:")
                    || low.startsWith("audio:") || low.startsWith("file:")
                    || HEX16.matcher(
                            inner.substring(inner.lastIndexOf('/') + 1)).matches();
            br.appendReplacement(sb2,
                    Matcher.quoteReplacement(drop ? "" : br.group(0)));
        }
        br.appendTail(sb2);
        return sb2.toString().replaceAll("\n{3,}", "\n\n").trim();
    }

    // ---------- 结构化形态：事件/history JSON 递归 ----------

    private static final String[] RECURSE_KEYS = {
            "payload", "content", "messages", "chat_events", "events",
            "resources", "attachments", "files", "media", "variants",
            "widgets", "placeholders", "transcript", "items", "images",
            "videos", "video", "audios", "audio", "artifacts", "tool_result",
            "tool_call", "tool_calls", "result", "output", "part", "parts",
            "block", "blocks", "elements", "entries", "attachment", "file",
            "image", "data", "message", "delta", "metadata",
    };
    private static final Set<String> MEDIA_TYPES = new HashSet<String>(
            Arrays.asList("image", "image_url", "video", "audio", "file",
                    "file_ref", "attachment", "artifact", "media"));

    private static Object maybeJson(Object v) {
        if (v instanceof String) {
            String t = ((String) v).trim();
            if (t.startsWith("{") || t.startsWith("[")) {
                Object parsed = Json.parseQuiet(t);
                return parsed != null ? parsed : v;
            }
        }
        return v;
    }

    private static String firstStr(Map<String, Object> map, String... keys) {
        for (String k : keys) {
            String v = Json.str(map, k);
            if (v != null) {
                return v;
            }
        }
        return null;
    }

    /** variants.original/thumbnail（或 media/metadata 内嵌）→ {url,mime,path}。 */
    private static String[] variants(Map<String, Object> node) {
        Map<String, Object> var = Json.asMap(node.get("variants"));
        if (var != null) {
            String u = Json.str(var, "original");
            if (u == null) {
                u = Json.str(var, "thumbnail");
            }
            if (u != null && (u.startsWith("https://") || u.startsWith("http://"))) {
                return new String[]{u, null, null};
            }
        }
        for (String key : new String[]{"media", "metadata"}) {
            Map<String, Object> child = Json.asMap(maybeJson(node.get(key)));
            if (child != null) {
                String[] sub = variants(child);
                String mime = sub[1] != null ? sub[1]
                        : firstStr(child, "mime_type", "media_type",
                                "content_type", "mimeType");
                String path = sub[2] != null ? sub[2] : Json.str(child, "path");
                if (sub[0] != null) {
                    return new String[]{sub[0], mime, path};
                }
            }
        }
        return new String[]{null, null, null};
    }

    /** tool 输出 metadata：{media_type, media_paths:[...]}（可嵌 output/stdout）。 */
    private static void metadataMediaPaths(Object val, Bag bag, int depth) {
        if (depth > 3) {
            return;
        }
        Map<String, Object> obj = Json.asMap(maybeJson(val));
        if (obj == null) {
            return;
        }
        String mtype = Json.str(obj, "media_type");
        if (mtype == null) {
            mtype = "image";
        }
        List<Object> paths = Json.asList(obj.get("media_paths"));
        if (paths != null) {
            for (Object p : paths) {
                String s = Json.strAny(p);
                if (s != null) {
                    bag.addDaemon(s, mtype, null, null, null);
                }
            }
        }
        for (String key : new String[]{"output", "stdout"}) {
            if (obj.containsKey(key)) {
                metadataMediaPaths(obj.get(key), bag, depth + 1);
            }
        }
    }

    private static void collectRecursive(Object nodeIn, Bag bag, int depth) {
        if (depth > 16 || bag.items.size() >= 32) {
            return;
        }
        Object node = maybeJson(nodeIn);
        List<Object> list = Json.asList(node);
        if (list != null) {
            for (Object item : list) {
                collectRecursive(item, bag, depth + 1);
            }
            return;
        }
        Map<String, Object> map = Json.asMap(node);
        if (map == null) {
            return;
        }
        String role = firstStr(map, "role", "sender");
        if (role != null && role.toLowerCase().equals("user")) {
            return; // 用户消息里的参考图不是生成结果
        }
        String ptypeRaw = firstStr(map, "type", "kind");
        String ptype = ptypeRaw == null ? "" : ptypeRaw.toLowerCase();
        String[] var = variants(map);
        String varUrl = var[0];
        String varPath = var[2];
        String mime = firstStr(map, "mime_type", "media_type",
                "content_type", "mimeType");
        if (mime == null) {
            mime = var[1];
        }
        String name = firstStr(map, "filename", "file_name", "name",
                "title", "alt", "label");

        if (ptype.equals("tool_call")) {
            Map<String, Object> result = Json.asMap(map.get("result"));
            if (result != null) {
                Map<String, Object> meta =
                        Json.asMap(maybeJson(result.get("metadata")));
                if (meta != null) {
                    String ftype = Json.str(meta, "file_type");
                    List<Object> paths = Json.asList(meta.get("file_paths"));
                    if (paths != null) {
                        for (Object p : paths) {
                            String s = Json.strAny(p);
                            if (s != null) {
                                bag.addDaemon(s, ftype, null, null, null);
                            }
                        }
                    }
                    if (meta.containsKey("output")) {
                        metadataMediaPaths(meta.get("output"), bag, 0);
                    }
                }
            }
        }
        if (ptype.equals("text") && map.get("text") instanceof String) {
            collectFromText((String) map.get("text"), bag);
        }

        // 内联 base64
        String b64 = firstStr(map, "data_base64", "b64_json", "base64");
        if (b64 == null && (ptype.equals("image") || ptype.equals("base64")
                || ptype.equals("video") || ptype.equals("audio")
                || (mime != null && (mime.startsWith("image/")
                || mime.startsWith("video/") || mime.startsWith("audio/"))))) {
            b64 = Json.str(map, "data");
        }
        Map<String, Object> src = Json.asMap(map.get("source"));
        if (b64 == null && src != null
                && "base64".equalsIgnoreCase(
                        Json.str(src, "type") == null ? "" : Json.str(src, "type"))) {
            b64 = Json.str(src, "data");
        }
        String effMime = mime;
        if (effMime == null && src != null) {
            effMime = firstStr(src, "media_type", "mime_type");
        }

        boolean handled = false;
        if (b64 != null) {
            String dataUrl;
            if (b64.startsWith("data:")) {
                dataUrl = b64;
            } else {
                String m = effMime != null ? effMime
                        : inferMimeFromExt(name == null ? "" : name);
                if (m == null) {
                    m = "image/png";
                }
                dataUrl = "data:" + m + ";base64," + b64;
            }
            bag.add(new Candidate(classifyKind(dataUrl, effMime, name),
                    "data", dataUrl, effMime, name, varUrl));
            handled = true;
        }

        if (!handled) {
            Object iu = map.get("image_url");
            String iuUrl = iu instanceof String ? Json.strAny(iu)
                    : iu instanceof Map ? Json.str(Json.asMap(iu), "url") : null;
            String url = firstStr(map, "url");
            if (url == null) {
                url = iuUrl;
            }
            if (url == null) {
                url = firstStr(map, "data_url", "href", "src", "uri",
                        "file_url", "download_url", "media_url", "video_url");
            }
            if (url != null) {
                if (url.startsWith("data:")) {
                    bag.add(new Candidate(classifyKind(url, effMime, name),
                            "data", url, effMime, name, varUrl));
                    handled = true;
                } else if (isDaemonRef(url)) {
                    // http 形态的 daemon 引用（如 media_grant 直链）保留原 URL
                    // 作 fallback：daemon 拉取失败时还能凭 grant 下载
                    String fb = varUrl != null ? varUrl
                            : (url.startsWith("https://") || url.startsWith("http://")
                                    ? url : null);
                    bag.addDaemon(url, ptype, effMime, name, fb);
                    handled = true;
                } else if (url.startsWith("https://") || url.startsWith("http://")) {
                    String kind = classifyKind(url, effMime, name);
                    String lowUrl = url.toLowerCase();
                    boolean looksDl = lowUrl.contains("/download")
                            || lowUrl.contains("download=1")
                            || url.contains("media_grant=");
                    if (MEDIA_TYPES.contains(ptype) || iu != null
                            || !"file".equals(kind) || looksDl) {
                        if ("file".equals(kind)) {
                            kind = ptype.equals("video") ? "video"
                                    : ptype.equals("audio") ? "audio" : "image";
                        }
                        bag.add(new Candidate(kind, "http", url, effMime,
                                name, varUrl));
                        handled = true;
                    }
                }
            }
        }

        if (!handled) {
            String path = firstStr(map, "path", "file_path", "fs_path",
                    "local_path", "relative_path", "image_path", "media_path",
                    "video_path", "output_path");
            if (path == null) {
                path = varPath;
            }
            if (path != null) {
                String kind = classifyKind(path, effMime, name);
                if (MEDIA_TYPES.contains(ptype) || !"file".equals(kind)
                        || varUrl != null || map.containsKey("image_path")
                        || map.containsKey("media_path")
                        || map.containsKey("video_path")) {
                    bag.addDaemon(path, ptype, effMime, name, varUrl);
                    handled = true;
                }
            }
        }

        if (!handled && varUrl != null) {
            String kind = classifyKind(varUrl, effMime, name);
            if ("file".equals(kind)) {
                kind = ptype.equals("video") ? "video"
                        : ptype.equals("audio") ? "audio" : "image";
            }
            bag.add(new Candidate(kind, "http", varUrl, effMime, name, null));
        }

        for (String key : RECURSE_KEYS) {
            if (map.containsKey(key)) {
                collectRecursive(map.get(key), bag, depth + 1);
            }
        }
    }

    /** 从任意事件/history JSON 递归提取媒体候选（已去重、剔除 user 回显）。 */
    static List<Candidate> collectCandidates(Object root) {
        Bag bag = new Bag();
        collectRecursive(root, bag, 0);
        Map<String, Object> rootMap = Json.asMap(root);
        if (rootMap != null) {
            // display_text/content 里的文本形态（结构化递归不扫普通字符串字段）
            List<Map<String, Object>> containers =
                    new ArrayList<Map<String, Object>>();
            containers.add(rootMap);
            Map<String, Object> payload = Json.asMap(rootMap.get("payload"));
            if (payload != null) {
                containers.add(payload);
            }
            for (Map<String, Object> cont : containers) {
                for (String key : new String[]{"display_text", "content"}) {
                    Object v = cont.get(key);
                    if (v instanceof String) {
                        collectFromText((String) v, bag);
                    }
                }
            }
        }
        return bag.items;
    }

    // ---------- /chat/history 本轮窗口 ----------

    private static String entryField(Object entry, String key) {
        Map<String, Object> map = Json.asMap(entry);
        if (map == null) {
            return null;
        }
        String v = Json.str(map, key);
        if (v != null) {
            return v;
        }
        return Json.str(Json.asMap(map.get("payload")), key);
    }

    static List<Object> historyEntries(Object hist) {
        Map<String, Object> map = Json.asMap(hist);
        if (map == null) {
            return new ArrayList<Object>();
        }
        Object rootObj = map.get("data") != null ? map.get("data")
                : map.get("result") != null ? map.get("result") : map;
        Map<String, Object> root = Json.asMap(rootObj);
        if (root == null) {
            return new ArrayList<Object>();
        }
        Object arr = root.get("chat_events") != null ? root.get("chat_events")
                : root.get("messages") != null ? root.get("messages")
                : root.get("items") != null ? root.get("items") : root;
        List<Object> list = Json.asList(arr);
        if (list == null) {
            return new ArrayList<Object>();
        }
        List<Object> entries = new ArrayList<Object>(list);
        // seq 降序时翻成升序
        Double firstSeq = null;
        Double lastSeq = null;
        for (Object e : entries) {
            Map<String, Object> em = Json.asMap(e);
            if (em != null && em.get("seq") instanceof Number) {
                double seq = ((Number) em.get("seq")).doubleValue();
                if (firstSeq == null) {
                    firstSeq = seq;
                }
                lastSeq = seq;
            }
        }
        if (firstSeq != null && lastSeq != null && firstSeq > lastSeq) {
            java.util.Collections.sort(entries, new java.util.Comparator<Object>() {
                @Override
                public int compare(Object a, Object b) {
                    return Double.compare(seqOf(a), seqOf(b));
                }
            });
        }
        return entries;
    }

    private static double seqOf(Object entry) {
        Map<String, Object> map = Json.asMap(entry);
        if (map != null && map.get("seq") instanceof Number) {
            return ((Number) map.get("seq")).doubleValue();
        }
        return Double.POSITIVE_INFINITY;
    }

    private static String entryRole(Object entry) {
        String event = entryField(entry, "event");
        if (event == null) {
            event = entryField(entry, "event_name");
        }
        event = event == null ? "" : event.toLowerCase();
        String role = entryField(entry, "role");
        if (role == null) {
            role = event.isEmpty() ? entryField(entry, "type") : event;
        }
        role = role == null ? "" : role.toLowerCase();
        if (event.equals("message.user") || role.endsWith(".user")) {
            return "user";
        }
        if (role.endsWith(".assistant")) {
            return "assistant";
        }
        return role;
    }

    /**
     * 本轮条目：匹配 node_id 的 user 条目之后、下一条 user 之前。
     * 匹配不到且 fallbackLatest 时取最后一轮。
     */
    static List<Object> historyTurn(Object hist, String nodeId,
                                    boolean fallbackLatest) {
        List<Object> entries = historyEntries(hist);
        if (entries.isEmpty()) {
            return new ArrayList<Object>();
        }
        String node = nodeId == null ? "" : nodeId.trim();
        int idx = -1;
        if (!node.isEmpty()) {
            String[] idKeys = {"node_id", "client_node_id", "request_id",
                    "message_id", "id"};
            for (int i = 0; i < entries.size(); i++) {
                Object e = entries.get(i);
                if (!"user".equals(entryRole(e))) {
                    continue;
                }
                Map<String, Object> em = Json.asMap(e);
                if (em == null) {
                    continue;
                }
                List<String> ids = new ArrayList<String>();
                for (String k : idKeys) {
                    ids.add(entryField(e, k));
                }
                Map<String, Object> payload = Json.asMap(em.get("payload"));
                Map<String, Object> meta = payload == null ? null
                        : Json.asMap(payload.get("metadata"));
                Map<String, Object> meta2 = Json.asMap(em.get("metadata"));
                for (Map<String, Object> m : new Map[]{meta, meta2}) {
                    if (m != null) {
                        ids.add(Json.str(m, "node_id"));
                        ids.add(Json.str(m, "client_node_id"));
                    }
                }
                if (ids.contains(node)) {
                    idx = i;
                }
            }
        }
        if (idx < 0) {
            if (!fallbackLatest) {
                return new ArrayList<Object>();
            }
            for (int i = entries.size() - 1; i >= 0; i--) {
                if ("user".equals(entryRole(entries.get(i)))) {
                    idx = i;
                    break;
                }
            }
            if (idx < 0) {
                return new ArrayList<Object>();
            }
        }
        List<Object> turn = new ArrayList<Object>();
        for (int i = idx + 1; i < entries.size(); i++) {
            if ("user".equals(entryRole(entries.get(i)))) {
                break;
            }
            turn.add(entries.get(i));
        }
        return turn;
    }

    static List<Candidate> extractFromHistory(Object hist, String nodeId,
                                              boolean fallbackLatest) {
        Bag bag = new Bag();
        for (Object entry : historyTurn(hist, nodeId, fallbackLatest)) {
            for (Candidate cand : collectCandidates(entry)) {
                bag.add(cand);
            }
        }
        return filterUploaded(bag.items, null);
    }

    // ---------- 完成判定 ----------

    private static final Set<String> PENDING_STOP = new HashSet<String>(
            Arrays.asList("tool_use", "tool_calls", "requires_action",
                    "approval", "needs_review", "waiting_review",
                    "pending_review", "review_required"));
    private static final Set<String> PENDING_STATUS = new HashSet<String>(
            Arrays.asList("waiting_approval", "pending_approval",
                    "needs_review", "waiting_review", "pending_review",
                    "review_required", "in_progress", "running", "pending",
                    "generating"));

    /** message_done 后是否还有工具/审批/后台任务在跑（媒体可能还没到）。 */
    static boolean messageDoneHasPendingWork(Map<String, Object> payload) {
        if (payload == null) {
            return false;
        }
        String stop = firstStr(payload, "stop_reason", "finish_reason");
        if (stop != null && PENDING_STOP.contains(stop.toLowerCase())) {
            return true;
        }
        String status = Json.str(payload, "status");
        if (status != null && PENDING_STATUS.contains(status.toLowerCase())) {
            return true;
        }
        List<Object> actions = Json.asList(payload.get("actions"));
        if (actions != null && !actions.isEmpty()) {
            return true;
        }
        if (Json.str(payload, "background_job_id") != null
                || Boolean.TRUE.equals(payload.get("is_background"))) {
            return true;
        }
        List<Object> ph = Json.asList(payload.get("placeholders"));
        if (ph != null) {
            for (Object item : ph) {
                Map<String, Object> p = Json.asMap(item);
                if (p == null) {
                    continue;
                }
                String pStatus = Json.str(p, "status");
                if (Boolean.FALSE.equals(p.get("resolved"))
                        || (pStatus != null
                        && PENDING_STATUS.contains(pStatus.toLowerCase()))) {
                    return true;
                }
            }
        }
        return false;
    }

    /** 回复只承诺稍后交付（后台生成中），需继续等而非当完成。 */
    static boolean textPromisesAsyncMedia(String text) {
        String t = text == null ? "" : text;
        String[] keys = {"正在生成", "生成中", "稍后", "马上就好", "请稍等",
                "完成后", "generating", "in progress", "will be ready"};
        String low = t.toLowerCase();
        for (String k : keys) {
            if (low.contains(k)) {
                return true;
            }
        }
        return false;
    }

    // ---------- daemon 响应字节提取 / data URL ----------

    static final class DaemonPayload {
        byte[] data;
        String mime;
    }

    /** daemon 文件响应 → 字节+mime：裸字节或 JSON 包裹的 base64/content。 */
    static DaemonPayload extractDaemonPayloadBytes(byte[] raw, int maxBytes) {
        if (raw == null || raw.length == 0) {
            return null;
        }
        if (raw[0] == '{') {
            Object parsed = Json.parseQuiet(
                    new String(raw, StandardCharsets.UTF_8));
            Map<String, Object> val = Json.asMap(parsed);
            if (val != null) {
                Map<String, Object> inner = Json.asMap(val.get("result"));
                if (inner == null) {
                    inner = val;
                }
                String mime = firstStr(inner, "mime_type", "content_type");
                if (mime == null) {
                    mime = firstStr(val, "mime_type", "content_type");
                }
                String encoding = firstStr(inner, "encoding");
                if (encoding == null) {
                    encoding = firstStr(val, "encoding");
                }
                encoding = encoding == null ? "" : encoding.toLowerCase();
                String b64 = firstStr(inner, "data_base64", "content_base64");
                if (b64 == null) {
                    b64 = firstStr(val, "data_base64", "content_base64");
                }
                if (b64 != null) {
                    String pure = b64.startsWith("data:") && b64.contains(",")
                            ? b64.substring(b64.indexOf(',') + 1) : b64;
                    byte[] data = decodeBase64Quiet(pure);
                    if (data != null && data.length > 0
                            && data.length <= maxBytes) {
                        DaemonPayload out = new DaemonPayload();
                        out.data = data;
                        String magic = detectMimeFromMagic(data);
                        out.mime = magic != null ? magic : mime;
                        return out;
                    }
                    return null;
                }
                Object textObj = inner.get("content") != null
                        ? inner.get("content") : inner.get("data");
                if (textObj == null) {
                    textObj = val.get("content") != null
                            ? val.get("content") : val.get("data");
                }
                if (textObj instanceof String && !((String) textObj).isEmpty()) {
                    String text = (String) textObj;
                    boolean looksText = text.contains("<") || text.contains("\n")
                            || text.contains("\r") || text.contains("{")
                            || text.contains(" ");
                    if (encoding.equals("utf8") || encoding.equals("utf-8")
                            || encoding.equals("text")
                            || (!encoding.equals("base64") && looksText)) {
                        byte[] data = text.getBytes(StandardCharsets.UTF_8);
                        if (data.length > maxBytes) {
                            return null;
                        }
                        DaemonPayload out = new DaemonPayload();
                        out.data = data;
                        out.mime = mime;
                        return out;
                    }
                    String pure = text.startsWith("data:") && text.contains(",")
                            ? text.substring(text.indexOf(',') + 1) : text.trim();
                    byte[] data = decodeBase64Quiet(pure);
                    if (data != null && data.length > 0
                            && data.length <= maxBytes) {
                        DaemonPayload out = new DaemonPayload();
                        out.data = data;
                        String magic = detectMimeFromMagic(data);
                        out.mime = magic != null ? magic : mime;
                        return out;
                    }
                    if (!encoding.equals("base64")
                            && text.getBytes(StandardCharsets.UTF_8).length
                            <= maxBytes) {
                        DaemonPayload out = new DaemonPayload();
                        out.data = text.getBytes(StandardCharsets.UTF_8);
                        out.mime = mime;
                        return out;
                    }
                    return null;
                }
            }
        }
        if (raw.length <= maxBytes) {
            DaemonPayload out = new DaemonPayload();
            out.data = raw;
            out.mime = detectMimeFromMagic(raw);
            return out;
        }
        return null;
    }

    static byte[] decodeBase64Quiet(String s) {
        try {
            return Base64.getMimeDecoder().decode(s);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    /** data:&lt;mime&gt;;base64,&lt;...&gt; → {mime, bytes}；非 data URL 返回 null。 */
    static Object[] parseDataUrl(String ref) {
        String s = ref == null ? "" : ref.trim();
        if (!s.startsWith("data:") || !s.contains(",")) {
            return null;
        }
        int comma = s.indexOf(',');
        String meta = s.substring(5, comma);
        String payload = s.substring(comma + 1);
        String mime = meta.split(";", 2)[0].trim();
        if (mime.isEmpty()) {
            mime = "application/octet-stream";
        }
        byte[] data;
        if (meta.contains(";base64")) {
            data = decodeBase64Quiet(payload);
            if (data == null) {
                return null;
            }
        } else {
            data = ProxyNet.percentDecode(payload)
                    .getBytes(StandardCharsets.UTF_8);
        }
        return new Object[]{mime, data};
    }
}
