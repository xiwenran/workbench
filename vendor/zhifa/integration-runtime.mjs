import { createRequire } from 'node:module';
function createModule() {
const require = createRequire(import.meta.url); const module = { exports: {} }; const exports = module.exports;
"use strict";
var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/import-preparation.js
var require_import_preparation = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/import-preparation.js"(exports2, module2) {
    var fs = require("fs");
    var path = require("path");
    function parseAttachmentSortKey(name) {
      const normalizedName = String(name || "").trim().replace(/（/g, "(").replace(/）/g, ")");
      const paren = normalizedName.match(/^\(\s*(\d+)\s*\)(?:\.[^.]+)?$/);
      if (paren) return [Number(paren[1]), -1];
      const m = normalizedName.match(/^(\d+)(?:[.\-_](\d+)|\s*\((\d+)\))?(?:\.[^.]+)?$/);
      if (!m) return null;
      const main = Number(m[1]);
      const sub = m[2] != null ? Number(m[2]) : m[3] != null ? Number(m[3]) : -1;
      return [main, sub];
    }
    function orderByUniformTemplate(items) {
      if (items.length < 2) return null;
      let template = null;
      const keyed = [];
      for (const item of items) {
        const name = path.basename(String(item.att.name || "")).trim().replace(/（/g, "(").replace(/）/g, ")");
        const m = name.match(/^(.*?)(\d+)(\D*)$/);
        if (!m) return null;
        const shape = `${m[1]}\0${m[3].toLowerCase()}`;
        if (template === null) template = shape;
        else if (template !== shape) return null;
        keyed.push({ ...item, num: Number(m[2]) });
      }
      return keyed.sort((a, b) => a.num - b.num || a.index - b.index);
    }
    var IMPORT_RANDOM_PREFIX_RE = /^[0-9a-f]{12}_(?=.)/;
    function attachmentSortName(att) {
      return path.basename(String(att.name || "")).replace(IMPORT_RANDOM_PREFIX_RE, "");
    }
    function orderAttachmentsForDownload(attachments = []) {
      const indexed = [...attachments].map((att, index) => ({
        att: { ...att, name: attachmentSortName(att) },
        original: att,
        index
      }));
      const uniform = orderByUniformTemplate(indexed);
      if (uniform) return uniform.map((item) => item.original);
      return indexed.sort((left, right) => {
        const leftName = left.att.name;
        const rightName = right.att.name;
        const leftKey = parseAttachmentSortKey(leftName);
        const rightKey = parseAttachmentSortKey(rightName);
        if (leftKey && rightKey) {
          const cmp = leftKey[0] - rightKey[0];
          if (cmp !== 0) return cmp;
          return leftKey[1] - rightKey[1] || left.index - right.index;
        }
        if (leftKey) return -1;
        if (rightKey) return 1;
        return left.index - right.index;
      }).map((item) => item.original);
    }
    function scanImportFolder(folderPath) {
      if (typeof folderPath !== "string" || !folderPath || !fs.existsSync(folderPath) || !fs.statSync(folderPath).isDirectory()) {
        const error = new Error("\u76EE\u5F55\u4E0D\u5B58\u5728: " + folderPath);
        error.statusCode = 400;
        error.code = "invalid_import_root";
        throw error;
      }
      const realRoot = fs.realpathSync(folderPath);
      function assertWithinRoot(targetPath) {
        const relative = path.relative(realRoot, fs.realpathSync(targetPath));
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
          const error = new Error("\u7D20\u6750\u8DEF\u5F84\u8D85\u51FA\u626B\u63CF\u76EE\u5F55: " + targetPath);
          error.statusCode = 403;
          error.code = "import_path_outside_root";
          throw error;
        }
      }
      function readEntries(dirPath, options) {
        assertWithinRoot(dirPath);
        return fs.readdirSync(dirPath, options);
      }
      function readMediaStat(filePath) {
        assertWithinRoot(filePath);
        return fs.statSync(filePath);
      }
      const imageExtensions = /* @__PURE__ */ new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
      const videoExtensions = /* @__PURE__ */ new Set([".mp4", ".mov", ".avi", ".mkv"]);
      function compareEntryNames(a, b) {
        const ka = parseAttachmentSortKey(a);
        const kb = parseAttachmentSortKey(b);
        if (ka && kb) {
          return ka[0] - kb[0] || ka[1] - kb[1];
        }
        if (ka) return -1;
        if (kb) return 1;
        return a.localeCompare(b, "zh-CN", { numeric: true });
      }
      function collectImagesFromDir(dirPath, extraDepth) {
        const entries = readEntries(dirPath, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).sort((a, b) => compareEntryNames(a.name, b.name));
        const images = [];
        const videos = [];
        for (const entry of entries) {
          const p = path.join(dirPath, entry.name);
          if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (imageExtensions.has(ext)) {
              images.push({ name: entry.name, path: p, size: readMediaStat(p).size });
            } else if (videoExtensions.has(ext)) {
              videos.push({ name: entry.name, path: p, size: readMediaStat(p).size });
            }
          } else if (entry.isDirectory() && extraDepth > 0) {
            const sub = collectImagesFromDir(p, extraDepth - 1);
            images.push(...sub.images);
            videos.push(...sub.videos);
          }
        }
        return { images, videos, hasVideo: videos.length > 0 };
      }
      function isLeafNoteDir(dirPath, allowedImageExtensions) {
        const entries = readEntries(dirPath, { withFileTypes: true }).filter((entry) => !entry.name.startsWith("."));
        return entries.some((entry) => entry.isFile() && allowedImageExtensions.has(path.extname(entry.name).toLowerCase()));
      }
      function hasMediaWithinNoteDepth(dirPath) {
        const collected = collectImagesFromDir(dirPath, 1);
        return collected.images.length > 0 || collected.videos.length > 0;
      }
      function getValidNoteSubfolders(dirPath) {
        return readEntries(dirPath, { withFileTypes: true }).filter((entry) => !entry.name.startsWith(".") && entry.isDirectory()).filter((entry) => hasMediaWithinNoteDepth(path.join(dirPath, entry.name))).sort((a, b) => compareEntryNames(a.name, b.name));
      }
      function isCoverName(fileName) {
        const parsed = path.parse(fileName);
        const base = parsed.name.toLowerCase().replace(/（/g, "(").replace(/）/g, ")").trim();
        return base === "0" || base === "cover" || base === "\u5C01\u9762" || /^0(?:\(\d+\)|\.\d+)$/.test(base);
      }
      function coverNamePriority(fileName) {
        const base = path.parse(fileName).name.toLowerCase().replace(/（/g, "(").replace(/）/g, ")").trim();
        if (base === "0") return 0;
        if (base === "cover") return 1;
        if (base === "\u5C01\u9762") return 2;
        if (/^0(?:\(\d+\)|\.\d+)$/.test(base)) return 3;
        return 99;
      }
      function collectDirectCoverCandidates(dirPath) {
        return readEntries(dirPath, { withFileTypes: true }).filter((entry) => !entry.name.startsWith(".") && entry.isFile()).filter((entry) => imageExtensions.has(path.extname(entry.name).toLowerCase()) && isCoverName(entry.name)).sort((a, b) => coverNamePriority(a.name) - coverNamePriority(b.name) || compareEntryNames(a.name, b.name)).map((entry) => {
          const p = path.join(dirPath, entry.name);
          return { name: entry.name, path: p, size: readMediaStat(p).size };
        });
      }
      function noteHasOwnCover(images) {
        return Array.isArray(images) && images.some((image) => image && isCoverName(image.name));
      }
      function prioritizeNoteImages(images) {
        if (!Array.isArray(images) || images.length <= 1) return images;
        return images.slice().sort((a, b) => {
          const aCover = a && isCoverName(a.name);
          const bCover = b && isCoverName(b.name);
          if (aCover && bCover) return coverNamePriority(a.name) - coverNamePriority(b.name);
          if (aCover) return -1;
          if (bCover) return 1;
          return 0;
        });
      }
      function hasDirectNonCoverMedia(dirPath) {
        const entries = readEntries(dirPath, { withFileTypes: true }).filter((entry) => !entry.name.startsWith(".") && entry.isFile());
        return entries.some((entry) => {
          const ext = path.extname(entry.name).toLowerCase();
          if (videoExtensions.has(ext)) return true;
          return imageExtensions.has(ext) && !isCoverName(entry.name);
        });
      }
      function isNumericEntryName(entryName) {
        const base = path.parse(entryName).name;
        return /^\d+([.(]\d+\)?)?$/.test(base);
      }
      function looksLikePptNoteFolderSet(entries) {
        if (!Array.isArray(entries) || entries.length === 0) return false;
        return entries.every((entry) => isNumericEntryName(entry.name));
      }
      function hasDirectMedia(dirPath) {
        const entries = readEntries(dirPath, { withFileTypes: true }).filter((entry) => !entry.name.startsWith(".") && entry.isFile());
        return entries.some((entry) => {
          const ext = path.extname(entry.name).toLowerCase();
          return imageExtensions.has(ext) || videoExtensions.has(ext);
        });
      }
      function describeRelativePath(targetPath) {
        return path.relative(folderPath, targetPath).split(path.sep).join("/");
      }
      function createImportScanError(message, statusCode, code, details = {}) {
        const error = new Error(message);
        error.statusCode = statusCode;
        error.code = code;
        error.details = details;
        return error;
      }
      function buildNote({
        contentGroup,
        topicName,
        noteEntry,
        noteFolderPath,
        pptTopic = "",
        sharedCover = null,
        sharedCoverWarnings = []
      }) {
        const { images: rawImages, videos, hasVideo } = collectImagesFromDir(noteFolderPath, 1);
        const ownImages = prioritizeNoteImages(rawImages);
        const images = sharedCover && !noteHasOwnCover(ownImages) ? [sharedCover, ...ownImages] : ownImages;
        const noteTitle = noteEntry.name;
        const noteKey = pptTopic ? `${contentGroup}/${pptTopic}/${noteTitle}` : `${topicName}/${noteTitle}`;
        return {
          noteKey,
          folderName: noteTitle,
          folderPath: noteFolderPath,
          images,
          imageCount: images.length,
          videos,
          videoCount: videos.length,
          firstImagePath: images[0]?.path || "",
          hasVideo,
          warnings: [...sharedCoverWarnings],
          contentGroup,
          accountGroup: contentGroup,
          pptTopic,
          noteTitle
        };
      }
      function detectScanMode(rootPath, firstLevelDirs2, allowedImageExtensions) {
        if (firstLevelDirs2.length === 0) return "multi";
        const leafDirCount = firstLevelDirs2.reduce((count, entry) => {
          const dirPath = path.join(rootPath, entry.name);
          return count + (isLeafNoteDir(dirPath, allowedImageExtensions) ? 1 : 0);
        }, 0);
        return leafDirCount / firstLevelDirs2.length >= 0.8 ? "single" : "multi";
      }
      const firstLevelDirs = readEntries(folderPath, { withFileTypes: true }).filter((entry) => !entry.name.startsWith(".") && entry.isDirectory()).sort((a, b) => compareEntryNames(a.name, b.name));
      const scanMode = detectScanMode(folderPath, firstLevelDirs, imageExtensions);
      let result;
      if (scanMode === "single") {
        const topicName = path.basename(folderPath);
        const notes = firstLevelDirs.map((noteEntry) => {
          const noteFolderPath = path.join(folderPath, noteEntry.name);
          const { images, videos, hasVideo } = collectImagesFromDir(noteFolderPath, 1);
          return {
            noteKey: `${topicName}/${noteEntry.name}`,
            folderName: noteEntry.name,
            folderPath: noteFolderPath,
            images,
            imageCount: images.length,
            videos,
            videoCount: videos.length,
            firstImagePath: images[0]?.path || "",
            hasVideo,
            warnings: [],
            contentGroup: topicName,
            accountGroup: topicName,
            pptTopic: "",
            noteTitle: noteEntry.name
          };
        });
        result = [{
          topic: topicName,
          contentGroup: topicName,
          accountGroup: topicName,
          path: folderPath,
          notes,
          scanMode
        }];
      } else {
        result = firstLevelDirs.map((topicEntry) => {
          const topicPath = path.join(folderPath, topicEntry.name);
          const topicChildren = readEntries(topicPath, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).sort((a, b) => compareEntryNames(a.name, b.name));
          const noteFolders = topicChildren.filter((e) => e.isDirectory());
          const directImages = topicChildren.filter((e) => e.isFile() && imageExtensions.has(path.extname(e.name).toLowerCase())).map((e) => {
            const p = path.join(topicPath, e.name);
            return { name: e.name, path: p, size: readMediaStat(p).size };
          });
          let notes;
          if (noteFolders.length > 0) {
            notes = [];
            for (const entry of noteFolders) {
              const entryPath = path.join(topicPath, entry.name);
              const childNoteFolders = getValidNoteSubfolders(entryPath);
              const sharedCoverCandidates = collectDirectCoverCandidates(entryPath);
              const hasChildNotes = childNoteFolders.length > 0;
              const hasRootDirectMedia = hasDirectMedia(entryPath);
              const hasRootDirectContent = hasDirectNonCoverMedia(entryPath);
              if (hasChildNotes && hasRootDirectContent) {
                const relativePath = describeRelativePath(entryPath);
                throw createImportScanError(
                  `\u68C0\u6D4B\u5230\u6DF7\u5408\u7ED3\u6784\uFF1A${relativePath}\u3002\u8BE5\u76EE\u5F55\u6839\u90E8\u6709\u56FE\u7247\u6216\u89C6\u9891\uFF0C\u540C\u65F6\u4E0B\u7EA7\u5B50\u6587\u4EF6\u5939\u4E5F\u6709\u7D20\u6750\u3002\u8BF7\u786E\u8BA4\uFF1A\u6839\u90E8\u7D20\u6750\u662F\u5426\u4E5F\u7B97\u4E00\u7BC7\u7B14\u8BB0\uFF0C\u8FD8\u662F\u53EA\u53D1\u5E03\u4E0B\u7EA7\u5B50\u6587\u4EF6\u5939\uFF1F`,
                  400,
                  "mixed_import_structure",
                  {
                    path: entryPath,
                    relativePath
                  }
                );
              }
              const looksLikePptTopic = hasChildNotes && (sharedCoverCandidates.length > 0 || hasRootDirectMedia || !isNumericEntryName(entry.name) && looksLikePptNoteFolderSet(childNoteFolders) || childNoteFolders.length >= 2);
              if (looksLikePptTopic) {
                const sharedCover = sharedCoverCandidates[0] || null;
                const sharedCoverWarnings = sharedCoverCandidates.length > 1 ? [`\u5171\u4EAB\u5C01\u9762\u5019\u9009\u8D85\u8FC7 1 \u4E2A\uFF1A${sharedCoverCandidates.map((item) => item.name).join("\u3001")}\uFF0C\u5DF2\u5148\u4F7F\u7528 ${sharedCover.name}`] : [];
                for (const childNoteEntry of childNoteFolders) {
                  notes.push(buildNote({
                    contentGroup: topicEntry.name,
                    topicName: topicEntry.name,
                    noteEntry: childNoteEntry,
                    noteFolderPath: path.join(entryPath, childNoteEntry.name),
                    pptTopic: entry.name,
                    sharedCover,
                    sharedCoverWarnings
                  }));
                }
              } else {
                notes.push(buildNote({
                  contentGroup: topicEntry.name,
                  topicName: topicEntry.name,
                  noteEntry: entry,
                  noteFolderPath: entryPath
                }));
              }
            }
          } else {
            const directVideos = topicChildren.filter((e) => e.isFile() && videoExtensions.has(path.extname(e.name).toLowerCase())).map((e) => {
              const p = path.join(topicPath, e.name);
              return { name: e.name, path: p, size: readMediaStat(p).size };
            });
            const hasVideo = directVideos.length > 0;
            notes = directImages.length > 0 || directVideos.length > 0 ? [{
              noteKey: `${topicEntry.name}/${topicEntry.name}`,
              folderName: topicEntry.name,
              folderPath: topicPath,
              images: directImages,
              imageCount: directImages.length,
              videos: directVideos,
              videoCount: directVideos.length,
              firstImagePath: directImages[0]?.path || "",
              hasVideo,
              warnings: [],
              contentGroup: topicEntry.name,
              accountGroup: topicEntry.name,
              pptTopic: "",
              noteTitle: topicEntry.name
            }] : [];
          }
          return { topic: topicEntry.name, contentGroup: topicEntry.name, accountGroup: topicEntry.name, notes, scanMode };
        });
      }
      return result;
    }
    module2.exports = { scanImportFolder, parseAttachmentSortKey, orderAttachmentsForDownload };
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/publish-guard.js
var require_publish_guard = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/publish-guard.js"(exports2, module2) {
    var MIN_SAME_ACCOUNT_INTERVAL_MINUTES = 360;
    var MIN_SAME_ACCOUNT_INTERVAL_MS = MIN_SAME_ACCOUNT_INTERVAL_MINUTES * 60 * 1e3;
    var PLATFORM_ALIASES = /* @__PURE__ */ new Map([
      ["xiaohongshu", "xiaohongshu"],
      ["xiaohongshuaccount", "xiaohongshu"],
      ["\u5C0F\u7EA2\u4E66", "xiaohongshu"],
      ["douyin", "douyin"],
      ["douyinaccount", "douyin"],
      ["\u6296\u97F3", "douyin"]
    ]);
    function toIsoString(value) {
      if (value === null || value === void 0) return null;
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) return null;
      return date.toISOString();
    }
    function normalizePublishedEntry(value, now = Date.now()) {
      if (!value) return null;
      if (value === true) {
        return {
          submittedAt: toIsoString(now),
          observedPublishedAt: null
        };
      }
      if (typeof value !== "object" || Array.isArray(value)) {
        return null;
      }
      const submittedAt = toIsoString(
        value.submittedAt || value.lastSubmittedAt || value.createdAt || now
      );
      return {
        submittedAt,
        observedPublishedAt: toIsoString(
          value.observedPublishedAt || value.publishedAt || value.lastPublishedAt || null
        )
      };
    }
    function createSubmittedEntry(now = Date.now()) {
      return {
        submittedAt: toIsoString(now),
        observedPublishedAt: null
      };
    }
    function markEntryObservedPublished(entry, now = Date.now()) {
      const normalized = normalizePublishedEntry(entry, now) || createSubmittedEntry(now);
      return {
        ...normalized,
        observedPublishedAt: toIsoString(now)
      };
    }
    function shouldKeepEntryForPendingStatus(entry, now = Date.now(), guardMs = 2 * 60 * 1e3) {
      const normalized = normalizePublishedEntry(entry, now);
      if (!normalized) return false;
      if (normalized.observedPublishedAt) return false;
      const submittedAt = Date.parse(normalized.submittedAt || "");
      if (!Number.isFinite(submittedAt)) return false;
      return now - submittedAt < guardMs;
    }
    function normalizePlatformKey(platform) {
      const key = String(platform || "").trim().toLowerCase();
      return PLATFORM_ALIASES.get(key) || key;
    }
    function getPlatformLabel(platform) {
      const key = normalizePlatformKey(platform);
      if (key === "xiaohongshu") return "\u5C0F\u7EA2\u4E66";
      if (key === "douyin") return "\u6296\u97F3";
      return String(platform || "").trim();
    }
    function parsePublishTimestamp(value) {
      if (value instanceof Date) {
        const ts2 = value.getTime();
        return Number.isFinite(ts2) ? ts2 : null;
      }
      if (typeof value === "number") return Number.isFinite(value) ? value : null;
      const text = String(value || "").trim();
      if (!text) return null;
      const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?$/.test(text) ? text.replace(" ", "T") : text;
      const ts = new Date(normalized).getTime();
      return Number.isFinite(ts) ? ts : null;
    }
    function getRecordPlatformAccounts(record, options = {}) {
      const pendingOnly = options.pendingOnly === true;
      const isPending = typeof options.isPending === "function" ? options.isPending : (status) => status === "\u5F85\u53D1\u5E03";
      const accounts = [];
      const xhsAccount = String(record?.xiaohongshuAccount || "").trim();
      if (xhsAccount && (!pendingOnly || isPending(record?.xiaohongshuStatus))) {
        accounts.push({ platform: "xiaohongshu", platformLabel: "\u5C0F\u7EA2\u4E66", account: xhsAccount });
      }
      const douyinAccount = String(record?.douyinAccount || "").trim();
      if (douyinAccount && (!pendingOnly || isPending(record?.douyinStatus))) {
        accounts.push({ platform: "douyin", platformLabel: "\u6296\u97F3", account: douyinAccount });
      }
      return accounts;
    }
    function buildSameAccountKey(platform, account) {
      return `${normalizePlatformKey(platform)}:${String(account || "").trim()}`;
    }
    function findSameAccountIntervalViolations(entries, options = {}) {
      const minIntervalMs = Math.max(
        MIN_SAME_ACCOUNT_INTERVAL_MS,
        Number(options.minIntervalMs) || 0
      );
      const getTime = options.getTime || ((entry) => entry.publishTime);
      const getPlatformAccounts = options.getPlatformAccounts || ((entry) => [{
        platform: entry.platform,
        platformLabel: getPlatformLabel(entry.platform),
        account: entry.account
      }]);
      const getLabel = options.getLabel || ((entry) => entry.noteKey || entry.recordId || entry.title || "unknown");
      const groups = /* @__PURE__ */ new Map();
      const violations = [];
      for (const entry of Array.isArray(entries) ? entries : []) {
        const rawTime = getTime(entry);
        const platformAccounts = getPlatformAccounts(entry).filter((item) => item?.account);
        if (rawTime === null || rawTime === void 0 || String(rawTime).trim() === "") {
          continue;
        }
        const ts = parsePublishTimestamp(rawTime);
        if (ts === null && platformAccounts.length > 0) {
          for (const item of platformAccounts) {
            violations.push({
              type: "invalid_time",
              platform: normalizePlatformKey(item.platform),
              platformLabel: item.platformLabel || getPlatformLabel(item.platform),
              account: item.account,
              label: getLabel(entry)
            });
          }
          continue;
        }
        for (const item of platformAccounts) {
          const key = buildSameAccountKey(item.platform, item.account);
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push({
            ts,
            label: getLabel(entry),
            platform: normalizePlatformKey(item.platform),
            platformLabel: item.platformLabel || getPlatformLabel(item.platform),
            account: item.account
          });
        }
      }
      for (const items of groups.values()) {
        items.sort((a, b) => a.ts - b.ts);
        for (const [prev, next] of items.slice(1).map((item, index) => [items[index], item])) {
          const gapMs = next.ts - prev.ts;
          if (gapMs < minIntervalMs) {
            violations.push({
              type: "too_close",
              platform: next.platform,
              platformLabel: next.platformLabel,
              account: next.account,
              previousLabel: prev.label,
              nextLabel: next.label,
              previousTime: prev.ts,
              nextTime: next.ts,
              gapMs,
              minIntervalMs
            });
          }
        }
      }
      return violations;
    }
    function canUseSameAccountSlot(lastTimestamp, nextTimestamp, minIntervalMs = MIN_SAME_ACCOUNT_INTERVAL_MS) {
      if (lastTimestamp === null || lastTimestamp === void 0) return true;
      if (!Number.isFinite(lastTimestamp) || !Number.isFinite(nextTimestamp)) return false;
      return nextTimestamp - lastTimestamp >= Math.max(0, Number(minIntervalMs) || 0);
    }
    module2.exports = {
      normalizePublishedEntry,
      createSubmittedEntry,
      markEntryObservedPublished,
      shouldKeepEntryForPendingStatus,
      MIN_SAME_ACCOUNT_INTERVAL_MINUTES,
      MIN_SAME_ACCOUNT_INTERVAL_MS,
      normalizePlatformKey,
      getPlatformLabel,
      parsePublishTimestamp,
      getRecordPlatformAccounts,
      buildSameAccountKey,
      findSameAccountIntervalViolations,
      canUseSameAccountSlot
    };
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/schedule-constraints.json
var require_schedule_constraints = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/schedule-constraints.json"(exports2, module2) {
    module2.exports = {
      minSameAccountIntervalMinutes: 361,
      uniqueMinuteAcrossBatch: true,
      minCrossStoreTopicIntervalMinutes: 2880,
      topicVolumeWindowDays: 7,
      topicVolumeMaxCount: 10,
      topicVolumeLongWindowDays: 30,
      templateReuseIntervalMinutes: 10080
    };
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/scheduler-allocator.js
var require_scheduler_allocator = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/scheduler-allocator.js"(exports2, module2) {
    var fs = require("fs");
    var path = require("path");
    var { parsePublishTimestamp } = require_publish_guard();
    var TEMPLATE_REUSE_INTERVAL_MINUTES = 10080;
    var SUPPORTED_PLATFORMS = /* @__PURE__ */ new Set(["xiaohongshu", "douyin"]);
    var EXACT_MINUTE_PATTERN = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/;
    var BEIJING_MINUTE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::00)?\+08:00$/;
    function normalizeAccountName(value) {
      return String(value ?? "").trim().toLowerCase();
    }
    function normalizeGroupKey(value) {
      return String(value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
    }
    function createInputError(message, violations) {
      const error = new Error(message);
      error.statusCode = 400;
      if (violations) error.violations = violations;
      return error;
    }
    function readPositiveNumber(parsed, field) {
      const value = Number(parsed[field]);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`schedule-constraints.json \u4E2D ${field} \u65E0\u6548: ${parsed[field]}`);
      }
      return value;
    }
    function normalizeConstraints(parsed) {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("schedule-constraints.json \u7EA6\u675F\u5FC5\u987B\u662F\u5BF9\u8C61");
      }
      const minutes = readPositiveNumber(parsed, "minSameAccountIntervalMinutes");
      const crossStoreTopicIntervalMinutes = readPositiveNumber(parsed, "minCrossStoreTopicIntervalMinutes");
      const topicVolumeWindowDays = readPositiveNumber(parsed, "topicVolumeWindowDays");
      const topicVolumeMaxCount = readPositiveNumber(parsed, "topicVolumeMaxCount");
      const topicVolumeLongWindowDays = readPositiveNumber(parsed, "topicVolumeLongWindowDays");
      return {
        minSameAccountIntervalMinutes: minutes,
        minCrossStoreTopicIntervalMinutes: crossStoreTopicIntervalMinutes,
        topicVolumeWindowDays,
        topicVolumeMaxCount,
        topicVolumeLongWindowDays
      };
    }
    var _constraintsCache = null;
    function loadConstraints() {
      if (!_constraintsCache) {
        _constraintsCache = normalizeConstraints(require_schedule_constraints());
      }
      return _constraintsCache;
    }
    function normalizeCoverageStrategy(value) {
      const raw = String(value || "").trim() || "minimum";
      const aliases = /* @__PURE__ */ new Map([
        ["strict", "strict"],
        ["\u4E25\u683C\u8986\u76D6", "strict"],
        ["balanced", "balanced"],
        ["\u5C3D\u91CF\u8986\u76D6", "balanced"],
        ["minimum", "minimum"],
        ["\u53EA\u4FDD\u5E95\u53D1\u5E03", "minimum"]
      ]);
      const normalized = aliases.get(raw);
      if (!normalized) {
        throw createInputError("coverageStrategy \u4EC5\u652F\u6301 strict/\u4E25\u683C\u8986\u76D6\u3001balanced/\u5C3D\u91CF\u8986\u76D6\u3001minimum/\u53EA\u4FDD\u5E95\u53D1\u5E03");
      }
      return normalized;
    }
    function parseStrictTimestamp(value) {
      const text = String(value || "").trim();
      const explicit = text.match(BEIJING_MINUTE_PATTERN);
      if (explicit) {
        const timestamp = Date.parse(text.replace(" ", "T"));
        if (!Number.isFinite(timestamp)) return null;
        const calendar = new Date(timestamp + 8 * 60 * 60 * 1e3);
        if (calendar.getUTCFullYear() !== Number(explicit[1]) || calendar.getUTCMonth() + 1 !== Number(explicit[2]) || calendar.getUTCDate() !== Number(explicit[3]) || calendar.getUTCHours() !== Number(explicit[4]) || calendar.getUTCMinutes() !== Number(explicit[5])) return null;
        return timestamp;
      }
      const dateMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{1,2}):(\d{2}))?/);
      if (dateMatch) {
        const year = Number(dateMatch[1]);
        const month = Number(dateMatch[2]);
        const day = Number(dateMatch[3]);
        const calendarDate = new Date(year, month - 1, day);
        if (calendarDate.getFullYear() !== year || calendarDate.getMonth() !== month - 1 || calendarDate.getDate() !== day) {
          return null;
        }
        if (dateMatch[4] !== void 0) {
          const hour = Number(dateMatch[4]);
          const minute = Number(dateMatch[5]);
          if (hour > 23 || minute > 59) return null;
        }
      }
      return parsePublishTimestamp(value);
    }
    function formatMinute(timestamp, rawPublishTime) {
      if (BEIJING_MINUTE_PATTERN.test(String(rawPublishTime || "").trim())) {
        return new Date(timestamp + 8 * 60 * 60 * 1e3).toISOString().slice(0, 16).replace("T", " ");
      }
      const date = new Date(timestamp);
      const pad = (value) => String(value).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    var RESERVATION_SCOPES = /* @__PURE__ */ new Set(["topic", "time"]);
    function normalizeExistingReservations(value) {
      if (value === void 0) return [];
      if (!Array.isArray(value)) throw createInputError("existingReservations \u5FC5\u987B\u662F\u6570\u7EC4");
      const normalized = value.map((item) => {
        const platform = String(item?.platform || "").trim();
        const account = String(item?.account || "").trim();
        const timestamp = parseStrictTimestamp(item?.publishTime);
        if (!SUPPORTED_PLATFORMS.has(platform) || !account || timestamp === null) {
          throw createInputError("\u5DF2\u6709\u6392\u671F\u8BB0\u5F55\u7F3A\u5C11\u5408\u6CD5 platform\u3001account \u6216 publishTime");
        }
        const scope = String(item?.scope || "topic").trim() || "topic";
        if (!RESERVATION_SCOPES.has(scope)) {
          throw createInputError(`\u5DF2\u6709\u6392\u671F\u8BB0\u5F55\u7684 scope \u53EA\u80FD\u662F topic \u6216 time\uFF0C\u5B9E\u9645\u4E3A "${item?.scope}"`);
        }
        const topicKey = String(item?.topicKey || "").trim();
        const storeGroup = String(item?.storeGroup || "").trim();
        return {
          platform,
          account,
          scope,
          accountKey: `${platform}:${normalizeAccountName(account)}`,
          accountLabel: `${platform}:${account}`,
          timestamp,
          minute: formatMinute(timestamp, item.publishTime),
          noteKey: String(item?.noteKey || ""),
          template: parseNoteKey(item?.noteKey)?.template || "",
          templateKnown: Boolean(parseNoteKey(item?.noteKey)),
          topicKey,
          topicGroupKey: normalizeGroupKey(topicKey),
          storeGroup,
          storeGroupKey: normalizeGroupKey(storeGroup),
          storeGroupKnown: item?.storeGroupKnown !== false,
          constraintKind: String(item?.constraintKind || ""),
          label: `\u65E2\u6709\u6392\u671F:${String(item?.recordId || "")}:${platform}:${account}@${formatMinute(timestamp, item.publishTime)}`
        };
      });
      const deduped = /* @__PURE__ */ new Map();
      for (const reservation of normalized) {
        const key = `${reservation.accountKey} ${Math.floor(reservation.timestamp / 6e4)}`;
        const existing = deduped.get(key);
        if (!existing || existing.scope !== "topic" && reservation.scope === "topic") {
          deduped.set(key, reservation);
        }
      }
      return [...deduped.values()];
    }
    function normalizeStringArray(value) {
      if (!Array.isArray(value)) return null;
      return value.map((item) => String(item || "").trim()).filter(Boolean);
    }
    function expandNoteFolders(noteFolders) {
      if (noteFolders === void 0) return null;
      if (!Array.isArray(noteFolders) || noteFolders.length === 0) {
        throw createInputError("noteFolders \u5FC5\u987B\u662F\u975E\u7A7A\u6570\u7EC4");
      }
      const noteKeys = /* @__PURE__ */ new Set();
      const topics = [];
      const seenTopics = /* @__PURE__ */ new Set();
      for (const folder of noteFolders) {
        const topic = String(folder?.topic || "").trim();
        if (!topic) throw createInputError("noteFolders \u4E2D\u5B58\u5728\u7A7A topic");
        const templates = normalizeStringArray(folder.templates);
        if (templates === null) throw createInputError(`noteFolders[${topic}].templates \u5FC5\u987B\u662F\u6570\u7EC4`);
        if (!seenTopics.has(topic)) {
          seenTopics.add(topic);
          topics.push(topic);
        }
        for (const template of templates) {
          noteKeys.add(`${topic}/${template}`);
        }
      }
      if (noteKeys.size === 0) throw createInputError("noteFolders \u4E2D\u6CA1\u6709\u53EF\u8C03\u5EA6\u6A21\u677F");
      return { noteKeys, topics };
    }
    function parseNoteKey(noteKey) {
      const text = String(noteKey || "");
      const index = text.lastIndexOf("/");
      if (index <= 0 || index === text.length - 1) return null;
      const topic = text.slice(0, index).trim();
      const template = text.slice(index + 1).trim();
      if (!topic || !template) return null;
      return { topic, template, compareKey: `${topic}/${template}` };
    }
    function buildStoreGroupIndex(accountGroups) {
      const index = /* @__PURE__ */ new Map();
      if (accountGroups && typeof accountGroups === "object" && !Array.isArray(accountGroups)) {
        for (const [account, group] of Object.entries(accountGroups)) {
          const key = normalizeAccountName(account);
          const value = String(group ?? "").trim();
          if (key && value) index.set(key, value);
        }
      }
      return index;
    }
    function buildTopicKeyIndex(currentItems) {
      const index = /* @__PURE__ */ new Map();
      if (Array.isArray(currentItems)) {
        for (const entry of currentItems) {
          const parsed = parseNoteKey(entry?.noteKey);
          const topicKey = String(entry?.topicKey ?? "").trim();
          if (parsed && topicKey) index.set(parsed.compareKey, topicKey);
        }
      }
      return index;
    }
    function normalizeScheduleItems(schedule, context, violations) {
      const normalized = [];
      schedule.forEach((raw, index) => {
        const label = `schedule[${index}]`;
        const platform = String(raw?.platform || "").trim();
        const account = String(raw?.account || "").trim();
        const noteKey = String(raw?.noteKey || "").trim();
        const rawPublishTime = raw?.publishTime;
        const problems = [];
        if (!SUPPORTED_PLATFORMS.has(platform)) problems.push(`platform \u5FC5\u987B\u662F xiaohongshu \u6216 douyin\uFF0C\u5B9E\u9645\u4E3A "${raw?.platform}"`);
        if (!account) problems.push("account \u4E0D\u80FD\u4E3A\u7A7A");
        const timestamp = parseStrictTimestamp(rawPublishTime);
        if (timestamp === null) {
          problems.push(`publishTime \u65E0\u6CD5\u89E3\u6790: ${rawPublishTime}`);
        } else if (!EXACT_MINUTE_PATTERN.test(String(rawPublishTime || "").trim()) && !BEIJING_MINUTE_PATTERN.test(String(rawPublishTime || "").trim())) {
          problems.push(`publishTime \u5FC5\u987B\u662F\u5177\u4F53\u5230\u5206\u949F\u7684 "YYYY-MM-DD HH:MM" \u6216 "YYYY-MM-DDTHH:MM+08:00" \u683C\u5F0F\uFF0C\u5B9E\u9645\u4E3A "${rawPublishTime}"`);
        }
        const noteKeyInfo = parseNoteKey(noteKey);
        if (!noteKeyInfo) problems.push(`noteKey \u683C\u5F0F\u5FC5\u987B\u4E3A "topic/template"\uFF0C\u5B9E\u9645\u4E3A "${noteKey}"`);
        if (problems.length > 0) {
          violations.push({ rule: "format", message: `${label}: ${problems.join("\uFF1B")}`, items: [label] });
          return;
        }
        const resolvedTopicKey = context.topicKeyByNoteKey.get(noteKeyInfo.compareKey) || noteKeyInfo.topic;
        const resolvedStoreGroup = context.storeGroupByAccount.get(normalizeAccountName(account)) || "";
        normalized.push({
          index,
          label,
          platform,
          account,
          accountKey: `${platform}:${normalizeAccountName(account)}`,
          accountLabel: `${platform}:${account}`,
          noteKey,
          noteKeyCompare: noteKeyInfo.compareKey,
          topic: noteKeyInfo.topic,
          template: noteKeyInfo.template,
          topicKey: resolvedTopicKey,
          topicGroupKey: normalizeGroupKey(resolvedTopicKey),
          storeGroup: resolvedStoreGroup,
          storeGroupKey: normalizeGroupKey(resolvedStoreGroup),
          timestamp,
          minute: formatMinute(timestamp, rawPublishTime)
        });
      });
      return normalized;
    }
    function checkMinInterval(items, reservations, minIntervalMinutes, violations) {
      const minIntervalMs = minIntervalMinutes * 60 * 1e3;
      const byAccount = /* @__PURE__ */ new Map();
      const addEntry = (entry) => {
        if (!byAccount.has(entry.accountKey)) byAccount.set(entry.accountKey, []);
        byAccount.get(entry.accountKey).push(entry);
      };
      for (const item of items) {
        addEntry({ accountKey: item.accountKey, platform: item.platform, account: item.account, timestamp: item.timestamp, minute: item.minute, label: item.label, isCurrent: true });
      }
      for (const reservation of reservations) {
        addEntry({ accountKey: reservation.accountKey, platform: reservation.platform, account: reservation.account, timestamp: reservation.timestamp, minute: reservation.minute, label: reservation.label, isCurrent: false });
      }
      for (const entries of byAccount.values()) {
        const sorted = entries.slice().sort((a, b) => a.timestamp - b.timestamp);
        for (let i = 1; i < sorted.length; i++) {
          const prev = sorted[i - 1];
          const curr = sorted[i];
          if (!prev.isCurrent && !curr.isCurrent) continue;
          const diffMinutes = Math.round((curr.timestamp - prev.timestamp) / 6e4);
          if (curr.timestamp - prev.timestamp < minIntervalMs) {
            violations.push({
              rule: "min_interval",
              message: `\u8D26\u53F7 ${curr.account}\uFF08${curr.platform}\uFF09\uFF1A${prev.minute} \u4E0E ${curr.minute} \u95F4\u9694 ${diffMinutes} \u5206\u949F\uFF0C\u4E0D\u8DB3 ${minIntervalMinutes} \u5206\u949F`,
              items: [prev.label, curr.label]
            });
          }
        }
      }
    }
    function checkDuplicateMinute(items, reservations, violations) {
      const byMinute = /* @__PURE__ */ new Map();
      const addEntry = (entry, isCurrent) => {
        const key = Math.floor(entry.timestamp / 6e4);
        if (!byMinute.has(key)) byMinute.set(key, { minute: entry.minute, labels: [], currentCount: 0 });
        const bucket = byMinute.get(key);
        const label = entry.label;
        bucket.labels.push(label);
        if (isCurrent) bucket.currentCount += 1;
      };
      for (const item of items) addEntry(item, true);
      for (const reservation of reservations) addEntry(reservation, false);
      for (const bucket of byMinute.values()) {
        if (bucket.labels.length > 1 && bucket.currentCount > 0) {
          violations.push({
            rule: "duplicate_minute",
            message: `\u53D1\u5E03\u5206\u949F ${bucket.minute} \u88AB ${bucket.labels.length} \u6761\u8BB0\u5F55\u5360\u7528\uFF0C\u5168\u5C40\u5206\u949F\u5FC5\u987B\u552F\u4E00\uFF1A${bucket.labels.join("\u3001")}`,
            items: bucket.labels
          });
        }
      }
    }
    function checkDuplicateNoteKey(items, violations) {
      const byPlatform = /* @__PURE__ */ new Map();
      for (const item of items) {
        if (!byPlatform.has(item.platform)) byPlatform.set(item.platform, /* @__PURE__ */ new Map());
        const byNoteKey = byPlatform.get(item.platform);
        if (!byNoteKey.has(item.noteKeyCompare)) byNoteKey.set(item.noteKeyCompare, []);
        byNoteKey.get(item.noteKeyCompare).push(item.label);
      }
      for (const [platform, byNoteKey] of byPlatform.entries()) {
        for (const [noteKey, labels] of byNoteKey.entries()) {
          if (labels.length > 1) {
            violations.push({
              rule: "duplicate_note_key",
              message: `\u5E73\u53F0 ${platform} \u5185 noteKey "${noteKey}" \u91CD\u590D\u51FA\u73B0 ${labels.length} \u6B21\uFF1A${labels.join("\u3001")}`,
              items: labels
            });
          }
        }
      }
    }
    function checkDuplicateTemplate(items, reservations, violations) {
      const entries = [
        ...items.map((item) => ({ ...item, isCurrent: true })),
        ...reservations.filter((item) => item.scope === "topic").map((item) => ({ ...item, isCurrent: false }))
      ];
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const a = entries[i], b = entries[j];
          if (!a.isCurrent && !b.isCurrent || a.accountKey !== b.accountKey || a.topicGroupKey !== b.topicGroupKey || Math.abs(a.timestamp - b.timestamp) >= TEMPLATE_REUSE_INTERVAL_MINUTES * 6e4) continue;
          const unknown = !a.isCurrent && !a.templateKnown || !b.isCurrent && !b.templateKnown;
          if (!unknown && a.template !== b.template) continue;
          violations.push({
            rule: unknown ? "legacy_template_unknown" : "duplicate_template",
            message: unknown ? `\u76F8\u5173\u5386\u53F2\u6A21\u677F\u672A\u77E5\uFF0C\u65E0\u6CD5\u6838\u5BF9\u540C\u8D26\u53F7\u540C\u9009\u9898\u6A21\u677F\u7684 7 \u5929\u95F4\u9694\uFF1A${a.label}\u3001${b.label}\uFF1B\u8BF7\u4FEE\u6B63\u53EF\u4FE1\u4E3B\u9898\u7D22\u5F15\u6216\u5C06\u65B0\u6392\u671F\u79FB\u81F3\u76F8\u9694\u6EE1 10080 \u5206\u949F` : `\u8D26\u53F7 ${a.accountLabel} \u540C\u9009\u9898\u300C${a.topicKey}\u300D\u6A21\u677F\u300C${a.template}\u300D\u95F4\u9694\u4E0D\u8DB3 10080 \u5206\u949F\uFF1A${a.label}\u3001${b.label}`,
            items: [a.label, b.label]
          });
        }
      }
    }
    function validateTemplateReuseAssignments(input, items) {
      if (input.allowTemplateReuseAcrossTopics !== true) return false;
      if (!Array.isArray(input.assignments) || input.assignments.length !== items.length) {
        throw createInputError("allowTemplateReuseAcrossTopics \u4EC5\u53EF\u4E0E\u8986\u76D6\u5168\u90E8\u6392\u671F\u6761\u76EE\u7684\u663E\u5F0F assignments \u4E00\u8D77\u4F7F\u7528");
      }
      const unmatched = new Map(items.map((item) => [`${item.platform}:${item.noteKeyCompare}`, item]));
      for (const assignment of input.assignments) {
        const noteKey = parseNoteKey(assignment?.noteKey);
        const key = `${String(assignment?.platform || "").trim()}:${noteKey?.compareKey || ""}`;
        const item = unmatched.get(key);
        if (!item || item.accountKey !== `${item.platform}:${normalizeAccountName(assignment?.account)}` || item.minute.slice(0, 10) !== String(assignment?.date || "").trim()) {
          throw createInputError("allowTemplateReuseAcrossTopics \u7684 assignments \u4E0E\u672C\u6B21 schedule \u7ED1\u5B9A\u4E0D\u4E00\u81F4");
        }
        unmatched.delete(key);
      }
      if (unmatched.size > 0) {
        throw createInputError("allowTemplateReuseAcrossTopics \u7684 assignments \u672A\u8986\u76D6\u5168\u90E8 schedule \u6761\u76EE");
      }
      return true;
    }
    function checkTopicSpacing(items, reservations, minCrossStoreIntervalMinutes, violations, approvals) {
      const minIntervalMs = minCrossStoreIntervalMinutes * 60 * 1e3;
      const byGroup = /* @__PURE__ */ new Map();
      const addEntry = (entry) => {
        if (!entry.storeGroupKey || !entry.topicGroupKey) {
          const missing = [];
          if (!entry.storeGroupKey) missing.push(`\u8D26\u53F7\u300C${entry.account}\u300D\u672A\u5728 accountGroups \u4E2D\u914D\u7F6E\u5E97\u94FA\u7EC4`);
          if (!entry.topicGroupKey) missing.push("\u65E0\u6CD5\u786E\u5B9A\u4E3B\u9898\uFF08currentItems \u4E2D\u67E5\u4E0D\u5230\u8BE5 noteKey \u5BF9\u5E94\u7684 topicKey\uFF09");
          violations.push({
            rule: "topic_spacing",
            message: `${entry.label}: \u65E0\u6CD5\u68C0\u67E5\u8DE8\u8D26\u53F7\u540C\u4E3B\u9898\u95F4\u9694\u2014\u2014${missing.join("\uFF1B")}`,
            items: [entry.label]
          });
          return;
        }
        const key = `${entry.platform} ${entry.topicGroupKey}`;
        if (!byGroup.has(key)) byGroup.set(key, []);
        byGroup.get(key).push(entry);
      };
      const pick = (source, isCurrent) => ({
        platform: source.platform,
        storeGroupKey: source.storeGroupKey,
        topicGroupKey: source.topicGroupKey,
        topicKey: source.topicKey,
        account: source.account,
        accountNameKey: normalizeAccountName(source.account),
        timestamp: source.timestamp,
        minute: source.minute,
        label: source.label,
        isCurrent,
        storeGroupKnown: source.storeGroupKnown !== false,
        constraintKind: String(source.constraintKind || "")
      });
      for (const item of items) addEntry(pick(item, true));
      for (const reservation of reservations) addEntry(pick(reservation, false));
      for (const entries of byGroup.values()) {
        const sorted = entries.slice().sort((a, b) => a.timestamp - b.timestamp);
        for (let i = 0; i < sorted.length; i++) {
          for (let j = i + 1; j < sorted.length; j++) {
            if (sorted[i].accountNameKey === sorted[j].accountNameKey) continue;
            if (!sorted[i].isCurrent && !sorted[j].isCurrent) continue;
            const diffMinutes = Math.round(Math.abs(sorted[j].timestamp - sorted[i].timestamp) / 6e4);
            const unknownLegacy = sorted[i].constraintKind === "legacy_store_group_unknown" || sorted[j].constraintKind === "legacy_store_group_unknown";
            if (unknownLegacy) {
              if (Math.abs(sorted[j].timestamp - sorted[i].timestamp) < minIntervalMs) {
                violations.push({
                  rule: "legacy_store_group_unknown",
                  message: `\u76F8\u5173\u540C\u4E3B\u9898\u5386\u53F2\u7F3A\u5C11\u53EF\u4FE1\u5E97\u94FA\u7EC4\uFF0C\u65E0\u6CD5\u8BC1\u660E\u4E0D\u662F\u8DE8\u5E97\u94FA\uFF1A${sorted[i].account}\uFF08${sorted[i].minute}\uFF09\u4E0E ${sorted[j].account}\uFF08${sorted[j].minute}\uFF09\u95F4\u9694 ${diffMinutes} \u5206\u949F\uFF0C\u4E0D\u8DB3 ${minCrossStoreIntervalMinutes} \u5206\u949F`,
                  items: [sorted[i].label, sorted[j].label]
                });
              }
            } else if (sorted[i].storeGroupKey === sorted[j].storeGroupKey) {
              approvals.push({
                rule: "topic_spacing_approval",
                platform: sorted[i].platform,
                topicKey: sorted[i].topicKey || sorted[i].topicGroupKey,
                storeGroup: sorted[i].storeGroupKey,
                accounts: [sorted[i].account, sorted[j].account],
                message: `\u540C\u5E97\u94FA\u540C\u4E3B\u9898\u8DE8\u8D26\u53F7\u9700\u4EBA\u5DE5\u5BA1\u6279\uFF1A${sorted[i].account}\uFF08${sorted[i].minute}\uFF09\u4E0E ${sorted[j].account}\uFF08${sorted[j].minute}\uFF09\u95F4\u9694 ${diffMinutes} \u5206\u949F`,
                items: [sorted[i].label, sorted[j].label]
              });
            } else if (Math.abs(sorted[j].timestamp - sorted[i].timestamp) < minIntervalMs) {
              violations.push({
                rule: "topic_spacing",
                message: `\u8DE8\u5E97\u94FA\u540C\u4E3B\u9898\u8DE8\u8D26\u53F7\uFF1A${sorted[i].account}\uFF08${sorted[i].minute}\uFF09\u4E0E ${sorted[j].account}\uFF08${sorted[j].minute}\uFF09\u95F4\u9694 ${diffMinutes} \u5206\u949F\uFF0C\u4E0D\u8DB3 ${minCrossStoreIntervalMinutes} \u5206\u949F`,
                items: [sorted[i].label, sorted[j].label]
              });
            }
          }
        }
      }
    }
    function checkTopicVolume(items, reservations, constraints, warnings, topicVolumeStats) {
      const shortWindowMs = constraints.topicVolumeWindowDays * 24 * 60 * 60 * 1e3;
      const longWindowMs = constraints.topicVolumeLongWindowDays * 24 * 60 * 60 * 1e3;
      const byGroup = /* @__PURE__ */ new Map();
      const addEntry = (entry) => {
        if (!entry.topicGroupKey) return;
        const key = `${entry.platform} ${entry.topicGroupKey}`;
        if (!byGroup.has(key)) {
          byGroup.set(key, { platform: entry.platform, topicKey: entry.topicKey || entry.topicGroupKey, timestamps: [] });
        }
        byGroup.get(key).timestamps.push(entry.timestamp);
      };
      for (const item of items) {
        addEntry({ platform: item.platform, topicGroupKey: item.topicGroupKey, topicKey: item.topicKey, timestamp: item.timestamp });
      }
      for (const reservation of reservations) {
        addEntry({ platform: reservation.platform, topicGroupKey: reservation.topicGroupKey, topicKey: reservation.topicKey, timestamp: reservation.timestamp });
      }
      const maxCountInWindow = (sortedTimestamps, windowMs) => {
        let left = 0;
        let max = 0;
        for (let right = 0; right < sortedTimestamps.length; right++) {
          while (sortedTimestamps[right] - sortedTimestamps[left] > windowMs) left++;
          max = Math.max(max, right - left + 1);
        }
        return max;
      };
      for (const { platform, topicKey, timestamps } of byGroup.values()) {
        const sorted = timestamps.slice().sort((a, b) => a - b);
        const shortCount = maxCountInWindow(sorted, shortWindowMs);
        const longCount = maxCountInWindow(sorted, longWindowMs);
        topicVolumeStats.push({
          platform,
          topicKey,
          windowDays: constraints.topicVolumeWindowDays,
          count: shortCount,
          longWindowDays: constraints.topicVolumeLongWindowDays,
          longCount
        });
        if (shortCount > constraints.topicVolumeMaxCount) {
          warnings.push(
            `\u5E73\u53F0 ${platform} \u4E3B\u9898\u300C${topicKey}\u300D\u5728 ${constraints.topicVolumeWindowDays} \u5929\u7A97\u53E3\u5185\u7D2F\u8BA1\u53D1\u5E03 ${shortCount} \u6761\uFF0C\u8D85\u8FC7\u4E0A\u9650 ${constraints.topicVolumeMaxCount} \u6761\uFF08\u8D85\u51FA ${shortCount - constraints.topicVolumeMaxCount} \u6761\uFF09`
          );
        }
      }
    }
    function checkNoteFolderCoverage(items, noteFolderInfo, allowPartialSchedule, violations) {
      if (!noteFolderInfo) return;
      const scheduledNoteKeys = new Set(items.map((item) => item.noteKeyCompare));
      const missingFromUniverse = items.filter((item) => !noteFolderInfo.noteKeys.has(item.noteKeyCompare));
      if (missingFromUniverse.length > 0) {
        violations.push({
          rule: "note_missing",
          message: `\u4EE5\u4E0B noteKey \u4E0D\u5728 noteFolders \u58F0\u660E\u7684\u6A21\u677F\u96C6\u5408\u5185\uFF1A${missingFromUniverse.map((item) => item.noteKey).join("\u3001")}`,
          items: missingFromUniverse.map((item) => item.label)
        });
      }
      if (!allowPartialSchedule) {
        const unscheduled = [...noteFolderInfo.noteKeys].filter((noteKey) => !scheduledNoteKeys.has(noteKey));
        if (unscheduled.length > 0) {
          violations.push({
            rule: "note_missing",
            message: `\u4EE5\u4E0B\u7B14\u8BB0\u672A\u88AB\u6392\u5165\u672C\u6B21 schedule\uFF08\u672A\u5F00\u542F\u90E8\u5206\u6392\u671F\uFF09\uFF1A${unscheduled.join("\u3001")}`,
            items: unscheduled
          });
        }
      }
    }
    function checkCoverageStrategy(items, coverageStrategy, topicsUniverse, violations, warnings) {
      if (coverageStrategy === "minimum") return;
      if (topicsUniverse.size === 0) return;
      const coveredByAccount = /* @__PURE__ */ new Map();
      for (const item of items) {
        if (!coveredByAccount.has(item.accountKey)) {
          coveredByAccount.set(item.accountKey, { accountLabel: item.accountLabel, covered: /* @__PURE__ */ new Set() });
        }
        coveredByAccount.get(item.accountKey).covered.add(item.topicGroupKey);
      }
      for (const { accountLabel, covered } of coveredByAccount.values()) {
        if (covered.size < topicsUniverse.size) {
          const message = `\u8D26\u53F7 ${accountLabel}\uFF1A\u53EA\u8986\u76D6 ${covered.size}/${topicsUniverse.size} \u4E2A\u4E3B\u9898`;
          if (coverageStrategy === "strict") {
            violations.push({ rule: "coverage", message, items: [accountLabel] });
          } else if (coverageStrategy === "balanced") {
            warnings.push(message);
          }
        }
      }
    }
    function validateImportSchedule(input, explicitConstraints) {
      const constraints = explicitConstraints === void 0 ? loadConstraints() : normalizeConstraints(explicitConstraints);
      const violations = [];
      const warnings = [];
      if (!Array.isArray(input?.schedule) || input.schedule.length === 0) {
        throw createInputError("schedule \u5FC5\u987B\u662F\u975E\u7A7A\u6570\u7EC4", [
          { rule: "format", message: "schedule \u5FC5\u987B\u662F\u975E\u7A7A\u6570\u7EC4", items: [] }
        ]);
      }
      const reservations = normalizeExistingReservations(input.existingReservations);
      const coverageStrategy = normalizeCoverageStrategy(input.coverageStrategy);
      const allowPartialSchedule = input.allowPartialSchedule === true;
      const noteFolderInfo = expandNoteFolders(input.noteFolders);
      const resolveContext = {
        topicKeyByNoteKey: buildTopicKeyIndex(input.currentItems),
        storeGroupByAccount: buildStoreGroupIndex(input.accountGroups)
      };
      const items = normalizeScheduleItems(input.schedule, resolveContext, violations);
      if (input.allowTemplateReuseAcrossTopics !== void 0 && typeof input.allowTemplateReuseAcrossTopics !== "boolean") {
        throw createInputError("allowTemplateReuseAcrossTopics \u5FC5\u987B\u662F\u5E03\u5C14\u503C");
      }
      validateTemplateReuseAssignments(input, items);
      checkMinInterval(items, reservations, constraints.minSameAccountIntervalMinutes, violations);
      checkDuplicateMinute(items, reservations, violations);
      checkDuplicateNoteKey(items, violations);
      checkDuplicateTemplate(items, reservations, violations);
      const topicScopedReservations = reservations.filter((reservation) => reservation.scope === "topic");
      const approvals = [];
      checkTopicSpacing(
        items,
        topicScopedReservations,
        constraints.minCrossStoreTopicIntervalMinutes,
        violations,
        approvals
      );
      const topicVolumeStats = [];
      checkTopicVolume(items, topicScopedReservations, constraints, warnings, topicVolumeStats);
      checkNoteFolderCoverage(items, noteFolderInfo, allowPartialSchedule, violations);
      const topicsUniverse = new Set(
        (noteFolderInfo ? noteFolderInfo.topics : items.map((item) => item.topicKey)).map(normalizeGroupKey)
      );
      checkCoverageStrategy(items, coverageStrategy, topicsUniverse, violations, warnings);
      if (violations.length > 0) {
        const message = `\u6392\u671F\u6821\u9A8C\u672A\u901A\u8FC7\uFF08\u5171 ${violations.length} \u9879\uFF09\uFF1A${violations.map((v) => v.message).join("\uFF1B")}`;
        throw createInputError(message, violations);
      }
      return {
        ok: true,
        schedule: input.schedule,
        // approvals：规则 B（同店铺同主题跨账号）命中的条目，不是违规，需要人工审批放行。
        // topicVolume：规则 C（7 天窗口告警，已并入 stats.warnings）+ 规则 D（30 天窗口纯统计）的明细。
        approvals,
        topicVolume: topicVolumeStats,
        stats: {
          scheduledCount: input.schedule.length,
          coverageStrategy,
          warnings,
          topicVolumeWindowDays: constraints.topicVolumeWindowDays,
          topicVolumeLongWindowDays: constraints.topicVolumeLongWindowDays
        },
        constraints: {
          templateReuseIntervalMinutes: TEMPLATE_REUSE_INTERVAL_MINUTES,
          minSameAccountIntervalMinutes: constraints.minSameAccountIntervalMinutes,
          minCrossStoreTopicIntervalMinutes: constraints.minCrossStoreTopicIntervalMinutes,
          topicVolumeWindowDays: constraints.topicVolumeWindowDays,
          topicVolumeMaxCount: constraints.topicVolumeMaxCount,
          topicVolumeLongWindowDays: constraints.topicVolumeLongWindowDays,
          // 无条件为 true：分钟唯一已是不可关闭的硬约束，这里只是保持返回契约不变。
          uniqueMinuteAcrossBatch: true,
          seed: String(input.seed || "")
        }
      };
    }
    module2.exports = { validateImportSchedule };
  }
});

// scripts/zhifa-integration-config.cjs
var require_zhifa_integration_config = __commonJS({
  "scripts/zhifa-integration-config.cjs"(exports2, module2) {
    "use strict";
    var fs = require("node:fs");
    var path = require("node:path");
    var crypto = require("node:crypto");
    var state;
    function configure(value) {
      if (!value.publishFactsRoot || !path.isAbsolute(value.publishFactsRoot)) throw new Error("\u56FE\u8A00\u5171\u4EAB\u53D1\u5E03\u4E8B\u5B9E\u76EE\u5F55\u5C1A\u672A\u521D\u59CB\u5316");
      state = value;
    }
    function ready() {
      if (!state) throw new Error("\u56FE\u8A00\u77E5\u53D1\u8FD0\u884C\u76EE\u5F55\u5C1A\u672A\u521D\u59CB\u5316");
      return state;
    }
    function getRuntimePaths() {
      const root = ready().root;
      const facts = ready().publishFactsRoot;
      for (const item of ["cache", "tmp", "logs", "publish-attempts", "history.json"]) {
        const target = path.join(root, item);
        if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error("\u77E5\u53D1\u8FD0\u884C\u8BB0\u5F55\u5305\u542B\u5F02\u5E38\u94FE\u63A5");
      }
      for (const item of ["publish-attempts", "ledger.json", "history.json"]) {
        const target = path.join(facts, item);
        if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error("\u5171\u4EAB\u53D1\u5E03\u4E8B\u5B9E\u5305\u542B\u5F02\u5E38\u94FE\u63A5");
      }
      const log = path.join(root, "logs", "publisher-debug.log");
      if (fs.existsSync(log) && fs.lstatSync(log).isSymbolicLink()) throw new Error("\u77E5\u53D1\u8FD0\u884C\u65E5\u5FD7\u5305\u542B\u5F02\u5E38\u94FE\u63A5");
      return { dataDir: root, configDir: root, cacheDir: path.join(root, "cache"), tempDir: path.join(root, "tmp"), logsDir: path.join(root, "logs"), publishAttemptsDir: path.join(facts, "publish-attempts"), historyPath: path.join(facts, "history.json") };
    }
    function read(name, fallback = {}, root = ready().root) {
      try {
        const file = path.join(root, name + ".json");
        if (!fs.lstatSync(file).isFile()) throw new Error("\u77E5\u53D1\u8BB0\u5F55\u5305\u542B\u5F02\u5E38\u94FE\u63A5");
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return fallback;
        throw new Error("\u77E5\u53D1\u8FD0\u884C\u8BB0\u5F55\u65E0\u6CD5\u8BFB\u53D6");
      }
    }
    function save(name, data, root = ready().root) {
      fs.mkdirSync(root, { recursive: true, mode: 448 });
      const file = path.join(root, name + ".json");
      const tmp = file + "." + crypto.randomUUID() + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 384, flag: "wx" });
      fs.renameSync(tmp, file);
    }
    function readFact(name) {
      const value = read(name, {}, ready().publishFactsRoot);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("\u5171\u4EAB\u53D1\u5E03\u4E8B\u5B9E\u683C\u5F0F\u65E0\u6548\uFF0C\u5DF2\u505C\u6B62\u53D1\u5E03");
      return value;
    }
    function loadConfig() {
      return ready().config;
    }
    function saveConfig(config) {
      ready().config = config;
      save("account-mappings", { accountMapping: config.accountMapping || {}, yixiaoerAccountCache: config.yixiaoerAccountCache || {} });
    }
    function readPlatformDefaultAuthorization(platform) {
      const list = read("authorization", {})[platform] || [];
      return { allowed: list.length > 0, accounts: new Set(list), accountsPath: "\u56FE\u8A00\u8D26\u53F7\u6388\u6743", reason: list.length ? "" : "\u5C1A\u672A\u660E\u786E\u6388\u6743\u8D26\u53F7" };
    }
    module2.exports = {
      configure,
      read,
      save,
      loadConfig,
      saveConfig,
      getRuntimePaths,
      isFeishuConfigured(config) {
        const f = config.feishu || config;
        return Boolean(f.appId && f.appSecret && (f.appToken && f.tableId || Object.values(f.tables || {}).some((t) => t.appToken && t.tableId)));
      },
      getRecordTempDir(id) {
        if (!/^[\w-]+$/.test(id)) throw new Error("\u8BB0\u5F55\u7F16\u53F7\u65E0\u6548");
        const dir = path.join(getRuntimePaths().tempDir, id);
        fs.mkdirSync(dir, { recursive: true, mode: 448 });
        if (fs.realpathSync(dir) !== dir) throw new Error("\u77E5\u53D1\u7D20\u6750\u76EE\u5F55\u5305\u542B\u5F02\u5E38\u94FE\u63A5");
        return dir;
      },
      readPlatformDefaultAuthorization,
      readLedger: () => readFact("ledger"),
      saveLedger: (value) => save("ledger", value, ready().publishFactsRoot),
      readHistory: () => readFact("history"),
      saveHistory: (value) => save("history", value, ready().publishFactsRoot),
      getHistoryPath: () => getRuntimePaths().historyPath,
      readImportRecovery: () => read("import-recovery"),
      saveImportRecovery: (value) => save("import-recovery", value),
      readAiWritingCache: () => read("writing-cache"),
      saveAiWritingCache: (value) => save("writing-cache", value)
    };
  }
});

// ../zhifa/node_modules/delayed-stream/lib/delayed_stream.js
var require_delayed_stream = __commonJS({
  "../zhifa/node_modules/delayed-stream/lib/delayed_stream.js"(exports2, module2) {
    var Stream = require("stream").Stream;
    var util = require("util");
    module2.exports = DelayedStream;
    function DelayedStream() {
      this.source = null;
      this.dataSize = 0;
      this.maxDataSize = 1024 * 1024;
      this.pauseStream = true;
      this._maxDataSizeExceeded = false;
      this._released = false;
      this._bufferedEvents = [];
    }
    util.inherits(DelayedStream, Stream);
    DelayedStream.create = function(source, options) {
      var delayedStream = new this();
      options = options || {};
      for (var option in options) {
        delayedStream[option] = options[option];
      }
      delayedStream.source = source;
      var realEmit = source.emit;
      source.emit = function() {
        delayedStream._handleEmit(arguments);
        return realEmit.apply(source, arguments);
      };
      source.on("error", function() {
      });
      if (delayedStream.pauseStream) {
        source.pause();
      }
      return delayedStream;
    };
    Object.defineProperty(DelayedStream.prototype, "readable", {
      configurable: true,
      enumerable: true,
      get: function() {
        return this.source.readable;
      }
    });
    DelayedStream.prototype.setEncoding = function() {
      return this.source.setEncoding.apply(this.source, arguments);
    };
    DelayedStream.prototype.resume = function() {
      if (!this._released) {
        this.release();
      }
      this.source.resume();
    };
    DelayedStream.prototype.pause = function() {
      this.source.pause();
    };
    DelayedStream.prototype.release = function() {
      this._released = true;
      this._bufferedEvents.forEach(function(args) {
        this.emit.apply(this, args);
      }.bind(this));
      this._bufferedEvents = [];
    };
    DelayedStream.prototype.pipe = function() {
      var r = Stream.prototype.pipe.apply(this, arguments);
      this.resume();
      return r;
    };
    DelayedStream.prototype._handleEmit = function(args) {
      if (this._released) {
        this.emit.apply(this, args);
        return;
      }
      if (args[0] === "data") {
        this.dataSize += args[1].length;
        this._checkIfMaxDataSizeExceeded();
      }
      this._bufferedEvents.push(args);
    };
    DelayedStream.prototype._checkIfMaxDataSizeExceeded = function() {
      if (this._maxDataSizeExceeded) {
        return;
      }
      if (this.dataSize <= this.maxDataSize) {
        return;
      }
      this._maxDataSizeExceeded = true;
      var message = "DelayedStream#maxDataSize of " + this.maxDataSize + " bytes exceeded.";
      this.emit("error", new Error(message));
    };
  }
});

// ../zhifa/node_modules/combined-stream/lib/combined_stream.js
var require_combined_stream = __commonJS({
  "../zhifa/node_modules/combined-stream/lib/combined_stream.js"(exports2, module2) {
    var util = require("util");
    var Stream = require("stream").Stream;
    var DelayedStream = require_delayed_stream();
    module2.exports = CombinedStream;
    function CombinedStream() {
      this.writable = false;
      this.readable = true;
      this.dataSize = 0;
      this.maxDataSize = 2 * 1024 * 1024;
      this.pauseStreams = true;
      this._released = false;
      this._streams = [];
      this._currentStream = null;
      this._insideLoop = false;
      this._pendingNext = false;
    }
    util.inherits(CombinedStream, Stream);
    CombinedStream.create = function(options) {
      var combinedStream = new this();
      options = options || {};
      for (var option in options) {
        combinedStream[option] = options[option];
      }
      return combinedStream;
    };
    CombinedStream.isStreamLike = function(stream) {
      return typeof stream !== "function" && typeof stream !== "string" && typeof stream !== "boolean" && typeof stream !== "number" && !Buffer.isBuffer(stream);
    };
    CombinedStream.prototype.append = function(stream) {
      var isStreamLike = CombinedStream.isStreamLike(stream);
      if (isStreamLike) {
        if (!(stream instanceof DelayedStream)) {
          var newStream = DelayedStream.create(stream, {
            maxDataSize: Infinity,
            pauseStream: this.pauseStreams
          });
          stream.on("data", this._checkDataSize.bind(this));
          stream = newStream;
        }
        this._handleErrors(stream);
        if (this.pauseStreams) {
          stream.pause();
        }
      }
      this._streams.push(stream);
      return this;
    };
    CombinedStream.prototype.pipe = function(dest, options) {
      Stream.prototype.pipe.call(this, dest, options);
      this.resume();
      return dest;
    };
    CombinedStream.prototype._getNext = function() {
      this._currentStream = null;
      if (this._insideLoop) {
        this._pendingNext = true;
        return;
      }
      this._insideLoop = true;
      try {
        do {
          this._pendingNext = false;
          this._realGetNext();
        } while (this._pendingNext);
      } finally {
        this._insideLoop = false;
      }
    };
    CombinedStream.prototype._realGetNext = function() {
      var stream = this._streams.shift();
      if (typeof stream == "undefined") {
        this.end();
        return;
      }
      if (typeof stream !== "function") {
        this._pipeNext(stream);
        return;
      }
      var getStream = stream;
      getStream(function(stream2) {
        var isStreamLike = CombinedStream.isStreamLike(stream2);
        if (isStreamLike) {
          stream2.on("data", this._checkDataSize.bind(this));
          this._handleErrors(stream2);
        }
        this._pipeNext(stream2);
      }.bind(this));
    };
    CombinedStream.prototype._pipeNext = function(stream) {
      this._currentStream = stream;
      var isStreamLike = CombinedStream.isStreamLike(stream);
      if (isStreamLike) {
        stream.on("end", this._getNext.bind(this));
        stream.pipe(this, { end: false });
        return;
      }
      var value = stream;
      this.write(value);
      this._getNext();
    };
    CombinedStream.prototype._handleErrors = function(stream) {
      var self2 = this;
      stream.on("error", function(err) {
        self2._emitError(err);
      });
    };
    CombinedStream.prototype.write = function(data) {
      this.emit("data", data);
    };
    CombinedStream.prototype.pause = function() {
      if (!this.pauseStreams) {
        return;
      }
      if (this.pauseStreams && this._currentStream && typeof this._currentStream.pause == "function") this._currentStream.pause();
      this.emit("pause");
    };
    CombinedStream.prototype.resume = function() {
      if (!this._released) {
        this._released = true;
        this.writable = true;
        this._getNext();
      }
      if (this.pauseStreams && this._currentStream && typeof this._currentStream.resume == "function") this._currentStream.resume();
      this.emit("resume");
    };
    CombinedStream.prototype.end = function() {
      this._reset();
      this.emit("end");
    };
    CombinedStream.prototype.destroy = function() {
      this._reset();
      this.emit("close");
    };
    CombinedStream.prototype._reset = function() {
      this.writable = false;
      this._streams = [];
      this._currentStream = null;
    };
    CombinedStream.prototype._checkDataSize = function() {
      this._updateDataSize();
      if (this.dataSize <= this.maxDataSize) {
        return;
      }
      var message = "DelayedStream#maxDataSize of " + this.maxDataSize + " bytes exceeded.";
      this._emitError(new Error(message));
    };
    CombinedStream.prototype._updateDataSize = function() {
      this.dataSize = 0;
      var self2 = this;
      this._streams.forEach(function(stream) {
        if (!stream.dataSize) {
          return;
        }
        self2.dataSize += stream.dataSize;
      });
      if (this._currentStream && this._currentStream.dataSize) {
        this.dataSize += this._currentStream.dataSize;
      }
    };
    CombinedStream.prototype._emitError = function(err) {
      this._reset();
      this.emit("error", err);
    };
  }
});

// ../zhifa/node_modules/mime-db/db.json
var require_db = __commonJS({
  "../zhifa/node_modules/mime-db/db.json"(exports2, module2) {
    module2.exports = {
      "application/1d-interleaved-parityfec": {
        source: "iana"
      },
      "application/3gpdash-qoe-report+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/3gpp-ims+xml": {
        source: "iana",
        compressible: true
      },
      "application/3gpphal+json": {
        source: "iana",
        compressible: true
      },
      "application/3gpphalforms+json": {
        source: "iana",
        compressible: true
      },
      "application/a2l": {
        source: "iana"
      },
      "application/ace+cbor": {
        source: "iana"
      },
      "application/activemessage": {
        source: "iana"
      },
      "application/activity+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-costmap+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-costmapfilter+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-directory+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-endpointcost+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-endpointcostparams+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-endpointprop+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-endpointpropparams+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-error+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-networkmap+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-networkmapfilter+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-updatestreamcontrol+json": {
        source: "iana",
        compressible: true
      },
      "application/alto-updatestreamparams+json": {
        source: "iana",
        compressible: true
      },
      "application/aml": {
        source: "iana"
      },
      "application/andrew-inset": {
        source: "iana",
        extensions: ["ez"]
      },
      "application/applefile": {
        source: "iana"
      },
      "application/applixware": {
        source: "apache",
        extensions: ["aw"]
      },
      "application/at+jwt": {
        source: "iana"
      },
      "application/atf": {
        source: "iana"
      },
      "application/atfx": {
        source: "iana"
      },
      "application/atom+xml": {
        source: "iana",
        compressible: true,
        extensions: ["atom"]
      },
      "application/atomcat+xml": {
        source: "iana",
        compressible: true,
        extensions: ["atomcat"]
      },
      "application/atomdeleted+xml": {
        source: "iana",
        compressible: true,
        extensions: ["atomdeleted"]
      },
      "application/atomicmail": {
        source: "iana"
      },
      "application/atomsvc+xml": {
        source: "iana",
        compressible: true,
        extensions: ["atomsvc"]
      },
      "application/atsc-dwd+xml": {
        source: "iana",
        compressible: true,
        extensions: ["dwd"]
      },
      "application/atsc-dynamic-event-message": {
        source: "iana"
      },
      "application/atsc-held+xml": {
        source: "iana",
        compressible: true,
        extensions: ["held"]
      },
      "application/atsc-rdt+json": {
        source: "iana",
        compressible: true
      },
      "application/atsc-rsat+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rsat"]
      },
      "application/atxml": {
        source: "iana"
      },
      "application/auth-policy+xml": {
        source: "iana",
        compressible: true
      },
      "application/bacnet-xdd+zip": {
        source: "iana",
        compressible: false
      },
      "application/batch-smtp": {
        source: "iana"
      },
      "application/bdoc": {
        compressible: false,
        extensions: ["bdoc"]
      },
      "application/beep+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/calendar+json": {
        source: "iana",
        compressible: true
      },
      "application/calendar+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xcs"]
      },
      "application/call-completion": {
        source: "iana"
      },
      "application/cals-1840": {
        source: "iana"
      },
      "application/captive+json": {
        source: "iana",
        compressible: true
      },
      "application/cbor": {
        source: "iana"
      },
      "application/cbor-seq": {
        source: "iana"
      },
      "application/cccex": {
        source: "iana"
      },
      "application/ccmp+xml": {
        source: "iana",
        compressible: true
      },
      "application/ccxml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["ccxml"]
      },
      "application/cdfx+xml": {
        source: "iana",
        compressible: true,
        extensions: ["cdfx"]
      },
      "application/cdmi-capability": {
        source: "iana",
        extensions: ["cdmia"]
      },
      "application/cdmi-container": {
        source: "iana",
        extensions: ["cdmic"]
      },
      "application/cdmi-domain": {
        source: "iana",
        extensions: ["cdmid"]
      },
      "application/cdmi-object": {
        source: "iana",
        extensions: ["cdmio"]
      },
      "application/cdmi-queue": {
        source: "iana",
        extensions: ["cdmiq"]
      },
      "application/cdni": {
        source: "iana"
      },
      "application/cea": {
        source: "iana"
      },
      "application/cea-2018+xml": {
        source: "iana",
        compressible: true
      },
      "application/cellml+xml": {
        source: "iana",
        compressible: true
      },
      "application/cfw": {
        source: "iana"
      },
      "application/city+json": {
        source: "iana",
        compressible: true
      },
      "application/clr": {
        source: "iana"
      },
      "application/clue+xml": {
        source: "iana",
        compressible: true
      },
      "application/clue_info+xml": {
        source: "iana",
        compressible: true
      },
      "application/cms": {
        source: "iana"
      },
      "application/cnrp+xml": {
        source: "iana",
        compressible: true
      },
      "application/coap-group+json": {
        source: "iana",
        compressible: true
      },
      "application/coap-payload": {
        source: "iana"
      },
      "application/commonground": {
        source: "iana"
      },
      "application/conference-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/cose": {
        source: "iana"
      },
      "application/cose-key": {
        source: "iana"
      },
      "application/cose-key-set": {
        source: "iana"
      },
      "application/cpl+xml": {
        source: "iana",
        compressible: true,
        extensions: ["cpl"]
      },
      "application/csrattrs": {
        source: "iana"
      },
      "application/csta+xml": {
        source: "iana",
        compressible: true
      },
      "application/cstadata+xml": {
        source: "iana",
        compressible: true
      },
      "application/csvm+json": {
        source: "iana",
        compressible: true
      },
      "application/cu-seeme": {
        source: "apache",
        extensions: ["cu"]
      },
      "application/cwt": {
        source: "iana"
      },
      "application/cybercash": {
        source: "iana"
      },
      "application/dart": {
        compressible: true
      },
      "application/dash+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mpd"]
      },
      "application/dash-patch+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mpp"]
      },
      "application/dashdelta": {
        source: "iana"
      },
      "application/davmount+xml": {
        source: "iana",
        compressible: true,
        extensions: ["davmount"]
      },
      "application/dca-rft": {
        source: "iana"
      },
      "application/dcd": {
        source: "iana"
      },
      "application/dec-dx": {
        source: "iana"
      },
      "application/dialog-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/dicom": {
        source: "iana"
      },
      "application/dicom+json": {
        source: "iana",
        compressible: true
      },
      "application/dicom+xml": {
        source: "iana",
        compressible: true
      },
      "application/dii": {
        source: "iana"
      },
      "application/dit": {
        source: "iana"
      },
      "application/dns": {
        source: "iana"
      },
      "application/dns+json": {
        source: "iana",
        compressible: true
      },
      "application/dns-message": {
        source: "iana"
      },
      "application/docbook+xml": {
        source: "apache",
        compressible: true,
        extensions: ["dbk"]
      },
      "application/dots+cbor": {
        source: "iana"
      },
      "application/dskpp+xml": {
        source: "iana",
        compressible: true
      },
      "application/dssc+der": {
        source: "iana",
        extensions: ["dssc"]
      },
      "application/dssc+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xdssc"]
      },
      "application/dvcs": {
        source: "iana"
      },
      "application/ecmascript": {
        source: "iana",
        compressible: true,
        extensions: ["es", "ecma"]
      },
      "application/edi-consent": {
        source: "iana"
      },
      "application/edi-x12": {
        source: "iana",
        compressible: false
      },
      "application/edifact": {
        source: "iana",
        compressible: false
      },
      "application/efi": {
        source: "iana"
      },
      "application/elm+json": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/elm+xml": {
        source: "iana",
        compressible: true
      },
      "application/emergencycalldata.cap+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/emergencycalldata.comment+xml": {
        source: "iana",
        compressible: true
      },
      "application/emergencycalldata.control+xml": {
        source: "iana",
        compressible: true
      },
      "application/emergencycalldata.deviceinfo+xml": {
        source: "iana",
        compressible: true
      },
      "application/emergencycalldata.ecall.msd": {
        source: "iana"
      },
      "application/emergencycalldata.providerinfo+xml": {
        source: "iana",
        compressible: true
      },
      "application/emergencycalldata.serviceinfo+xml": {
        source: "iana",
        compressible: true
      },
      "application/emergencycalldata.subscriberinfo+xml": {
        source: "iana",
        compressible: true
      },
      "application/emergencycalldata.veds+xml": {
        source: "iana",
        compressible: true
      },
      "application/emma+xml": {
        source: "iana",
        compressible: true,
        extensions: ["emma"]
      },
      "application/emotionml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["emotionml"]
      },
      "application/encaprtp": {
        source: "iana"
      },
      "application/epp+xml": {
        source: "iana",
        compressible: true
      },
      "application/epub+zip": {
        source: "iana",
        compressible: false,
        extensions: ["epub"]
      },
      "application/eshop": {
        source: "iana"
      },
      "application/exi": {
        source: "iana",
        extensions: ["exi"]
      },
      "application/expect-ct-report+json": {
        source: "iana",
        compressible: true
      },
      "application/express": {
        source: "iana",
        extensions: ["exp"]
      },
      "application/fastinfoset": {
        source: "iana"
      },
      "application/fastsoap": {
        source: "iana"
      },
      "application/fdt+xml": {
        source: "iana",
        compressible: true,
        extensions: ["fdt"]
      },
      "application/fhir+json": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/fhir+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/fido.trusted-apps+json": {
        compressible: true
      },
      "application/fits": {
        source: "iana"
      },
      "application/flexfec": {
        source: "iana"
      },
      "application/font-sfnt": {
        source: "iana"
      },
      "application/font-tdpfr": {
        source: "iana",
        extensions: ["pfr"]
      },
      "application/font-woff": {
        source: "iana",
        compressible: false
      },
      "application/framework-attributes+xml": {
        source: "iana",
        compressible: true
      },
      "application/geo+json": {
        source: "iana",
        compressible: true,
        extensions: ["geojson"]
      },
      "application/geo+json-seq": {
        source: "iana"
      },
      "application/geopackage+sqlite3": {
        source: "iana"
      },
      "application/geoxacml+xml": {
        source: "iana",
        compressible: true
      },
      "application/gltf-buffer": {
        source: "iana"
      },
      "application/gml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["gml"]
      },
      "application/gpx+xml": {
        source: "apache",
        compressible: true,
        extensions: ["gpx"]
      },
      "application/gxf": {
        source: "apache",
        extensions: ["gxf"]
      },
      "application/gzip": {
        source: "iana",
        compressible: false,
        extensions: ["gz"]
      },
      "application/h224": {
        source: "iana"
      },
      "application/held+xml": {
        source: "iana",
        compressible: true
      },
      "application/hjson": {
        extensions: ["hjson"]
      },
      "application/http": {
        source: "iana"
      },
      "application/hyperstudio": {
        source: "iana",
        extensions: ["stk"]
      },
      "application/ibe-key-request+xml": {
        source: "iana",
        compressible: true
      },
      "application/ibe-pkg-reply+xml": {
        source: "iana",
        compressible: true
      },
      "application/ibe-pp-data": {
        source: "iana"
      },
      "application/iges": {
        source: "iana"
      },
      "application/im-iscomposing+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/index": {
        source: "iana"
      },
      "application/index.cmd": {
        source: "iana"
      },
      "application/index.obj": {
        source: "iana"
      },
      "application/index.response": {
        source: "iana"
      },
      "application/index.vnd": {
        source: "iana"
      },
      "application/inkml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["ink", "inkml"]
      },
      "application/iotp": {
        source: "iana"
      },
      "application/ipfix": {
        source: "iana",
        extensions: ["ipfix"]
      },
      "application/ipp": {
        source: "iana"
      },
      "application/isup": {
        source: "iana"
      },
      "application/its+xml": {
        source: "iana",
        compressible: true,
        extensions: ["its"]
      },
      "application/java-archive": {
        source: "apache",
        compressible: false,
        extensions: ["jar", "war", "ear"]
      },
      "application/java-serialized-object": {
        source: "apache",
        compressible: false,
        extensions: ["ser"]
      },
      "application/java-vm": {
        source: "apache",
        compressible: false,
        extensions: ["class"]
      },
      "application/javascript": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["js", "mjs"]
      },
      "application/jf2feed+json": {
        source: "iana",
        compressible: true
      },
      "application/jose": {
        source: "iana"
      },
      "application/jose+json": {
        source: "iana",
        compressible: true
      },
      "application/jrd+json": {
        source: "iana",
        compressible: true
      },
      "application/jscalendar+json": {
        source: "iana",
        compressible: true
      },
      "application/json": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["json", "map"]
      },
      "application/json-patch+json": {
        source: "iana",
        compressible: true
      },
      "application/json-seq": {
        source: "iana"
      },
      "application/json5": {
        extensions: ["json5"]
      },
      "application/jsonml+json": {
        source: "apache",
        compressible: true,
        extensions: ["jsonml"]
      },
      "application/jwk+json": {
        source: "iana",
        compressible: true
      },
      "application/jwk-set+json": {
        source: "iana",
        compressible: true
      },
      "application/jwt": {
        source: "iana"
      },
      "application/kpml-request+xml": {
        source: "iana",
        compressible: true
      },
      "application/kpml-response+xml": {
        source: "iana",
        compressible: true
      },
      "application/ld+json": {
        source: "iana",
        compressible: true,
        extensions: ["jsonld"]
      },
      "application/lgr+xml": {
        source: "iana",
        compressible: true,
        extensions: ["lgr"]
      },
      "application/link-format": {
        source: "iana"
      },
      "application/load-control+xml": {
        source: "iana",
        compressible: true
      },
      "application/lost+xml": {
        source: "iana",
        compressible: true,
        extensions: ["lostxml"]
      },
      "application/lostsync+xml": {
        source: "iana",
        compressible: true
      },
      "application/lpf+zip": {
        source: "iana",
        compressible: false
      },
      "application/lxf": {
        source: "iana"
      },
      "application/mac-binhex40": {
        source: "iana",
        extensions: ["hqx"]
      },
      "application/mac-compactpro": {
        source: "apache",
        extensions: ["cpt"]
      },
      "application/macwriteii": {
        source: "iana"
      },
      "application/mads+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mads"]
      },
      "application/manifest+json": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["webmanifest"]
      },
      "application/marc": {
        source: "iana",
        extensions: ["mrc"]
      },
      "application/marcxml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mrcx"]
      },
      "application/mathematica": {
        source: "iana",
        extensions: ["ma", "nb", "mb"]
      },
      "application/mathml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mathml"]
      },
      "application/mathml-content+xml": {
        source: "iana",
        compressible: true
      },
      "application/mathml-presentation+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-associated-procedure-description+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-deregister+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-envelope+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-msk+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-msk-response+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-protection-description+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-reception-report+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-register+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-register-response+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-schedule+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbms-user-service-description+xml": {
        source: "iana",
        compressible: true
      },
      "application/mbox": {
        source: "iana",
        extensions: ["mbox"]
      },
      "application/media-policy-dataset+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mpf"]
      },
      "application/media_control+xml": {
        source: "iana",
        compressible: true
      },
      "application/mediaservercontrol+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mscml"]
      },
      "application/merge-patch+json": {
        source: "iana",
        compressible: true
      },
      "application/metalink+xml": {
        source: "apache",
        compressible: true,
        extensions: ["metalink"]
      },
      "application/metalink4+xml": {
        source: "iana",
        compressible: true,
        extensions: ["meta4"]
      },
      "application/mets+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mets"]
      },
      "application/mf4": {
        source: "iana"
      },
      "application/mikey": {
        source: "iana"
      },
      "application/mipc": {
        source: "iana"
      },
      "application/missing-blocks+cbor-seq": {
        source: "iana"
      },
      "application/mmt-aei+xml": {
        source: "iana",
        compressible: true,
        extensions: ["maei"]
      },
      "application/mmt-usd+xml": {
        source: "iana",
        compressible: true,
        extensions: ["musd"]
      },
      "application/mods+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mods"]
      },
      "application/moss-keys": {
        source: "iana"
      },
      "application/moss-signature": {
        source: "iana"
      },
      "application/mosskey-data": {
        source: "iana"
      },
      "application/mosskey-request": {
        source: "iana"
      },
      "application/mp21": {
        source: "iana",
        extensions: ["m21", "mp21"]
      },
      "application/mp4": {
        source: "iana",
        extensions: ["mp4s", "m4p"]
      },
      "application/mpeg4-generic": {
        source: "iana"
      },
      "application/mpeg4-iod": {
        source: "iana"
      },
      "application/mpeg4-iod-xmt": {
        source: "iana"
      },
      "application/mrb-consumer+xml": {
        source: "iana",
        compressible: true
      },
      "application/mrb-publish+xml": {
        source: "iana",
        compressible: true
      },
      "application/msc-ivr+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/msc-mixer+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/msword": {
        source: "iana",
        compressible: false,
        extensions: ["doc", "dot"]
      },
      "application/mud+json": {
        source: "iana",
        compressible: true
      },
      "application/multipart-core": {
        source: "iana"
      },
      "application/mxf": {
        source: "iana",
        extensions: ["mxf"]
      },
      "application/n-quads": {
        source: "iana",
        extensions: ["nq"]
      },
      "application/n-triples": {
        source: "iana",
        extensions: ["nt"]
      },
      "application/nasdata": {
        source: "iana"
      },
      "application/news-checkgroups": {
        source: "iana",
        charset: "US-ASCII"
      },
      "application/news-groupinfo": {
        source: "iana",
        charset: "US-ASCII"
      },
      "application/news-transmission": {
        source: "iana"
      },
      "application/nlsml+xml": {
        source: "iana",
        compressible: true
      },
      "application/node": {
        source: "iana",
        extensions: ["cjs"]
      },
      "application/nss": {
        source: "iana"
      },
      "application/oauth-authz-req+jwt": {
        source: "iana"
      },
      "application/oblivious-dns-message": {
        source: "iana"
      },
      "application/ocsp-request": {
        source: "iana"
      },
      "application/ocsp-response": {
        source: "iana"
      },
      "application/octet-stream": {
        source: "iana",
        compressible: false,
        extensions: ["bin", "dms", "lrf", "mar", "so", "dist", "distz", "pkg", "bpk", "dump", "elc", "deploy", "exe", "dll", "deb", "dmg", "iso", "img", "msi", "msp", "msm", "buffer"]
      },
      "application/oda": {
        source: "iana",
        extensions: ["oda"]
      },
      "application/odm+xml": {
        source: "iana",
        compressible: true
      },
      "application/odx": {
        source: "iana"
      },
      "application/oebps-package+xml": {
        source: "iana",
        compressible: true,
        extensions: ["opf"]
      },
      "application/ogg": {
        source: "iana",
        compressible: false,
        extensions: ["ogx"]
      },
      "application/omdoc+xml": {
        source: "apache",
        compressible: true,
        extensions: ["omdoc"]
      },
      "application/onenote": {
        source: "apache",
        extensions: ["onetoc", "onetoc2", "onetmp", "onepkg"]
      },
      "application/opc-nodeset+xml": {
        source: "iana",
        compressible: true
      },
      "application/oscore": {
        source: "iana"
      },
      "application/oxps": {
        source: "iana",
        extensions: ["oxps"]
      },
      "application/p21": {
        source: "iana"
      },
      "application/p21+zip": {
        source: "iana",
        compressible: false
      },
      "application/p2p-overlay+xml": {
        source: "iana",
        compressible: true,
        extensions: ["relo"]
      },
      "application/parityfec": {
        source: "iana"
      },
      "application/passport": {
        source: "iana"
      },
      "application/patch-ops-error+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xer"]
      },
      "application/pdf": {
        source: "iana",
        compressible: false,
        extensions: ["pdf"]
      },
      "application/pdx": {
        source: "iana"
      },
      "application/pem-certificate-chain": {
        source: "iana"
      },
      "application/pgp-encrypted": {
        source: "iana",
        compressible: false,
        extensions: ["pgp"]
      },
      "application/pgp-keys": {
        source: "iana",
        extensions: ["asc"]
      },
      "application/pgp-signature": {
        source: "iana",
        extensions: ["asc", "sig"]
      },
      "application/pics-rules": {
        source: "apache",
        extensions: ["prf"]
      },
      "application/pidf+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/pidf-diff+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/pkcs10": {
        source: "iana",
        extensions: ["p10"]
      },
      "application/pkcs12": {
        source: "iana"
      },
      "application/pkcs7-mime": {
        source: "iana",
        extensions: ["p7m", "p7c"]
      },
      "application/pkcs7-signature": {
        source: "iana",
        extensions: ["p7s"]
      },
      "application/pkcs8": {
        source: "iana",
        extensions: ["p8"]
      },
      "application/pkcs8-encrypted": {
        source: "iana"
      },
      "application/pkix-attr-cert": {
        source: "iana",
        extensions: ["ac"]
      },
      "application/pkix-cert": {
        source: "iana",
        extensions: ["cer"]
      },
      "application/pkix-crl": {
        source: "iana",
        extensions: ["crl"]
      },
      "application/pkix-pkipath": {
        source: "iana",
        extensions: ["pkipath"]
      },
      "application/pkixcmp": {
        source: "iana",
        extensions: ["pki"]
      },
      "application/pls+xml": {
        source: "iana",
        compressible: true,
        extensions: ["pls"]
      },
      "application/poc-settings+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/postscript": {
        source: "iana",
        compressible: true,
        extensions: ["ai", "eps", "ps"]
      },
      "application/ppsp-tracker+json": {
        source: "iana",
        compressible: true
      },
      "application/problem+json": {
        source: "iana",
        compressible: true
      },
      "application/problem+xml": {
        source: "iana",
        compressible: true
      },
      "application/provenance+xml": {
        source: "iana",
        compressible: true,
        extensions: ["provx"]
      },
      "application/prs.alvestrand.titrax-sheet": {
        source: "iana"
      },
      "application/prs.cww": {
        source: "iana",
        extensions: ["cww"]
      },
      "application/prs.cyn": {
        source: "iana",
        charset: "7-BIT"
      },
      "application/prs.hpub+zip": {
        source: "iana",
        compressible: false
      },
      "application/prs.nprend": {
        source: "iana"
      },
      "application/prs.plucker": {
        source: "iana"
      },
      "application/prs.rdf-xml-crypt": {
        source: "iana"
      },
      "application/prs.xsf+xml": {
        source: "iana",
        compressible: true
      },
      "application/pskc+xml": {
        source: "iana",
        compressible: true,
        extensions: ["pskcxml"]
      },
      "application/pvd+json": {
        source: "iana",
        compressible: true
      },
      "application/qsig": {
        source: "iana"
      },
      "application/raml+yaml": {
        compressible: true,
        extensions: ["raml"]
      },
      "application/raptorfec": {
        source: "iana"
      },
      "application/rdap+json": {
        source: "iana",
        compressible: true
      },
      "application/rdf+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rdf", "owl"]
      },
      "application/reginfo+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rif"]
      },
      "application/relax-ng-compact-syntax": {
        source: "iana",
        extensions: ["rnc"]
      },
      "application/remote-printing": {
        source: "iana"
      },
      "application/reputon+json": {
        source: "iana",
        compressible: true
      },
      "application/resource-lists+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rl"]
      },
      "application/resource-lists-diff+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rld"]
      },
      "application/rfc+xml": {
        source: "iana",
        compressible: true
      },
      "application/riscos": {
        source: "iana"
      },
      "application/rlmi+xml": {
        source: "iana",
        compressible: true
      },
      "application/rls-services+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rs"]
      },
      "application/route-apd+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rapd"]
      },
      "application/route-s-tsid+xml": {
        source: "iana",
        compressible: true,
        extensions: ["sls"]
      },
      "application/route-usd+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rusd"]
      },
      "application/rpki-ghostbusters": {
        source: "iana",
        extensions: ["gbr"]
      },
      "application/rpki-manifest": {
        source: "iana",
        extensions: ["mft"]
      },
      "application/rpki-publication": {
        source: "iana"
      },
      "application/rpki-roa": {
        source: "iana",
        extensions: ["roa"]
      },
      "application/rpki-updown": {
        source: "iana"
      },
      "application/rsd+xml": {
        source: "apache",
        compressible: true,
        extensions: ["rsd"]
      },
      "application/rss+xml": {
        source: "apache",
        compressible: true,
        extensions: ["rss"]
      },
      "application/rtf": {
        source: "iana",
        compressible: true,
        extensions: ["rtf"]
      },
      "application/rtploopback": {
        source: "iana"
      },
      "application/rtx": {
        source: "iana"
      },
      "application/samlassertion+xml": {
        source: "iana",
        compressible: true
      },
      "application/samlmetadata+xml": {
        source: "iana",
        compressible: true
      },
      "application/sarif+json": {
        source: "iana",
        compressible: true
      },
      "application/sarif-external-properties+json": {
        source: "iana",
        compressible: true
      },
      "application/sbe": {
        source: "iana"
      },
      "application/sbml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["sbml"]
      },
      "application/scaip+xml": {
        source: "iana",
        compressible: true
      },
      "application/scim+json": {
        source: "iana",
        compressible: true
      },
      "application/scvp-cv-request": {
        source: "iana",
        extensions: ["scq"]
      },
      "application/scvp-cv-response": {
        source: "iana",
        extensions: ["scs"]
      },
      "application/scvp-vp-request": {
        source: "iana",
        extensions: ["spq"]
      },
      "application/scvp-vp-response": {
        source: "iana",
        extensions: ["spp"]
      },
      "application/sdp": {
        source: "iana",
        extensions: ["sdp"]
      },
      "application/secevent+jwt": {
        source: "iana"
      },
      "application/senml+cbor": {
        source: "iana"
      },
      "application/senml+json": {
        source: "iana",
        compressible: true
      },
      "application/senml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["senmlx"]
      },
      "application/senml-etch+cbor": {
        source: "iana"
      },
      "application/senml-etch+json": {
        source: "iana",
        compressible: true
      },
      "application/senml-exi": {
        source: "iana"
      },
      "application/sensml+cbor": {
        source: "iana"
      },
      "application/sensml+json": {
        source: "iana",
        compressible: true
      },
      "application/sensml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["sensmlx"]
      },
      "application/sensml-exi": {
        source: "iana"
      },
      "application/sep+xml": {
        source: "iana",
        compressible: true
      },
      "application/sep-exi": {
        source: "iana"
      },
      "application/session-info": {
        source: "iana"
      },
      "application/set-payment": {
        source: "iana"
      },
      "application/set-payment-initiation": {
        source: "iana",
        extensions: ["setpay"]
      },
      "application/set-registration": {
        source: "iana"
      },
      "application/set-registration-initiation": {
        source: "iana",
        extensions: ["setreg"]
      },
      "application/sgml": {
        source: "iana"
      },
      "application/sgml-open-catalog": {
        source: "iana"
      },
      "application/shf+xml": {
        source: "iana",
        compressible: true,
        extensions: ["shf"]
      },
      "application/sieve": {
        source: "iana",
        extensions: ["siv", "sieve"]
      },
      "application/simple-filter+xml": {
        source: "iana",
        compressible: true
      },
      "application/simple-message-summary": {
        source: "iana"
      },
      "application/simplesymbolcontainer": {
        source: "iana"
      },
      "application/sipc": {
        source: "iana"
      },
      "application/slate": {
        source: "iana"
      },
      "application/smil": {
        source: "iana"
      },
      "application/smil+xml": {
        source: "iana",
        compressible: true,
        extensions: ["smi", "smil"]
      },
      "application/smpte336m": {
        source: "iana"
      },
      "application/soap+fastinfoset": {
        source: "iana"
      },
      "application/soap+xml": {
        source: "iana",
        compressible: true
      },
      "application/sparql-query": {
        source: "iana",
        extensions: ["rq"]
      },
      "application/sparql-results+xml": {
        source: "iana",
        compressible: true,
        extensions: ["srx"]
      },
      "application/spdx+json": {
        source: "iana",
        compressible: true
      },
      "application/spirits-event+xml": {
        source: "iana",
        compressible: true
      },
      "application/sql": {
        source: "iana"
      },
      "application/srgs": {
        source: "iana",
        extensions: ["gram"]
      },
      "application/srgs+xml": {
        source: "iana",
        compressible: true,
        extensions: ["grxml"]
      },
      "application/sru+xml": {
        source: "iana",
        compressible: true,
        extensions: ["sru"]
      },
      "application/ssdl+xml": {
        source: "apache",
        compressible: true,
        extensions: ["ssdl"]
      },
      "application/ssml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["ssml"]
      },
      "application/stix+json": {
        source: "iana",
        compressible: true
      },
      "application/swid+xml": {
        source: "iana",
        compressible: true,
        extensions: ["swidtag"]
      },
      "application/tamp-apex-update": {
        source: "iana"
      },
      "application/tamp-apex-update-confirm": {
        source: "iana"
      },
      "application/tamp-community-update": {
        source: "iana"
      },
      "application/tamp-community-update-confirm": {
        source: "iana"
      },
      "application/tamp-error": {
        source: "iana"
      },
      "application/tamp-sequence-adjust": {
        source: "iana"
      },
      "application/tamp-sequence-adjust-confirm": {
        source: "iana"
      },
      "application/tamp-status-query": {
        source: "iana"
      },
      "application/tamp-status-response": {
        source: "iana"
      },
      "application/tamp-update": {
        source: "iana"
      },
      "application/tamp-update-confirm": {
        source: "iana"
      },
      "application/tar": {
        compressible: true
      },
      "application/taxii+json": {
        source: "iana",
        compressible: true
      },
      "application/td+json": {
        source: "iana",
        compressible: true
      },
      "application/tei+xml": {
        source: "iana",
        compressible: true,
        extensions: ["tei", "teicorpus"]
      },
      "application/tetra_isi": {
        source: "iana"
      },
      "application/thraud+xml": {
        source: "iana",
        compressible: true,
        extensions: ["tfi"]
      },
      "application/timestamp-query": {
        source: "iana"
      },
      "application/timestamp-reply": {
        source: "iana"
      },
      "application/timestamped-data": {
        source: "iana",
        extensions: ["tsd"]
      },
      "application/tlsrpt+gzip": {
        source: "iana"
      },
      "application/tlsrpt+json": {
        source: "iana",
        compressible: true
      },
      "application/tnauthlist": {
        source: "iana"
      },
      "application/token-introspection+jwt": {
        source: "iana"
      },
      "application/toml": {
        compressible: true,
        extensions: ["toml"]
      },
      "application/trickle-ice-sdpfrag": {
        source: "iana"
      },
      "application/trig": {
        source: "iana",
        extensions: ["trig"]
      },
      "application/ttml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["ttml"]
      },
      "application/tve-trigger": {
        source: "iana"
      },
      "application/tzif": {
        source: "iana"
      },
      "application/tzif-leap": {
        source: "iana"
      },
      "application/ubjson": {
        compressible: false,
        extensions: ["ubj"]
      },
      "application/ulpfec": {
        source: "iana"
      },
      "application/urc-grpsheet+xml": {
        source: "iana",
        compressible: true
      },
      "application/urc-ressheet+xml": {
        source: "iana",
        compressible: true,
        extensions: ["rsheet"]
      },
      "application/urc-targetdesc+xml": {
        source: "iana",
        compressible: true,
        extensions: ["td"]
      },
      "application/urc-uisocketdesc+xml": {
        source: "iana",
        compressible: true
      },
      "application/vcard+json": {
        source: "iana",
        compressible: true
      },
      "application/vcard+xml": {
        source: "iana",
        compressible: true
      },
      "application/vemmi": {
        source: "iana"
      },
      "application/vividence.scriptfile": {
        source: "apache"
      },
      "application/vnd.1000minds.decision-model+xml": {
        source: "iana",
        compressible: true,
        extensions: ["1km"]
      },
      "application/vnd.3gpp-prose+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp-prose-pc3ch+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp-v2x-local-service-information": {
        source: "iana"
      },
      "application/vnd.3gpp.5gnas": {
        source: "iana"
      },
      "application/vnd.3gpp.access-transfer-events+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.bsf+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.gmop+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.gtpc": {
        source: "iana"
      },
      "application/vnd.3gpp.interworking-data": {
        source: "iana"
      },
      "application/vnd.3gpp.lpp": {
        source: "iana"
      },
      "application/vnd.3gpp.mc-signalling-ear": {
        source: "iana"
      },
      "application/vnd.3gpp.mcdata-affiliation-command+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcdata-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcdata-payload": {
        source: "iana"
      },
      "application/vnd.3gpp.mcdata-service-config+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcdata-signalling": {
        source: "iana"
      },
      "application/vnd.3gpp.mcdata-ue-config+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcdata-user-profile+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-affiliation-command+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-floor-request+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-location-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-mbms-usage-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-service-config+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-signed+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-ue-config+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-ue-init-config+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcptt-user-profile+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-affiliation-command+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-affiliation-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-location-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-mbms-usage-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-service-config+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-transmission-request+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-ue-config+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mcvideo-user-profile+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.mid-call+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.ngap": {
        source: "iana"
      },
      "application/vnd.3gpp.pfcp": {
        source: "iana"
      },
      "application/vnd.3gpp.pic-bw-large": {
        source: "iana",
        extensions: ["plb"]
      },
      "application/vnd.3gpp.pic-bw-small": {
        source: "iana",
        extensions: ["psb"]
      },
      "application/vnd.3gpp.pic-bw-var": {
        source: "iana",
        extensions: ["pvb"]
      },
      "application/vnd.3gpp.s1ap": {
        source: "iana"
      },
      "application/vnd.3gpp.sms": {
        source: "iana"
      },
      "application/vnd.3gpp.sms+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.srvcc-ext+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.srvcc-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.state-and-event-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp.ussd+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp2.bcmcsinfo+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.3gpp2.sms": {
        source: "iana"
      },
      "application/vnd.3gpp2.tcap": {
        source: "iana",
        extensions: ["tcap"]
      },
      "application/vnd.3lightssoftware.imagescal": {
        source: "iana"
      },
      "application/vnd.3m.post-it-notes": {
        source: "iana",
        extensions: ["pwn"]
      },
      "application/vnd.accpac.simply.aso": {
        source: "iana",
        extensions: ["aso"]
      },
      "application/vnd.accpac.simply.imp": {
        source: "iana",
        extensions: ["imp"]
      },
      "application/vnd.acucobol": {
        source: "iana",
        extensions: ["acu"]
      },
      "application/vnd.acucorp": {
        source: "iana",
        extensions: ["atc", "acutc"]
      },
      "application/vnd.adobe.air-application-installer-package+zip": {
        source: "apache",
        compressible: false,
        extensions: ["air"]
      },
      "application/vnd.adobe.flash.movie": {
        source: "iana"
      },
      "application/vnd.adobe.formscentral.fcdt": {
        source: "iana",
        extensions: ["fcdt"]
      },
      "application/vnd.adobe.fxp": {
        source: "iana",
        extensions: ["fxp", "fxpl"]
      },
      "application/vnd.adobe.partial-upload": {
        source: "iana"
      },
      "application/vnd.adobe.xdp+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xdp"]
      },
      "application/vnd.adobe.xfdf": {
        source: "iana",
        extensions: ["xfdf"]
      },
      "application/vnd.aether.imp": {
        source: "iana"
      },
      "application/vnd.afpc.afplinedata": {
        source: "iana"
      },
      "application/vnd.afpc.afplinedata-pagedef": {
        source: "iana"
      },
      "application/vnd.afpc.cmoca-cmresource": {
        source: "iana"
      },
      "application/vnd.afpc.foca-charset": {
        source: "iana"
      },
      "application/vnd.afpc.foca-codedfont": {
        source: "iana"
      },
      "application/vnd.afpc.foca-codepage": {
        source: "iana"
      },
      "application/vnd.afpc.modca": {
        source: "iana"
      },
      "application/vnd.afpc.modca-cmtable": {
        source: "iana"
      },
      "application/vnd.afpc.modca-formdef": {
        source: "iana"
      },
      "application/vnd.afpc.modca-mediummap": {
        source: "iana"
      },
      "application/vnd.afpc.modca-objectcontainer": {
        source: "iana"
      },
      "application/vnd.afpc.modca-overlay": {
        source: "iana"
      },
      "application/vnd.afpc.modca-pagesegment": {
        source: "iana"
      },
      "application/vnd.age": {
        source: "iana",
        extensions: ["age"]
      },
      "application/vnd.ah-barcode": {
        source: "iana"
      },
      "application/vnd.ahead.space": {
        source: "iana",
        extensions: ["ahead"]
      },
      "application/vnd.airzip.filesecure.azf": {
        source: "iana",
        extensions: ["azf"]
      },
      "application/vnd.airzip.filesecure.azs": {
        source: "iana",
        extensions: ["azs"]
      },
      "application/vnd.amadeus+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.amazon.ebook": {
        source: "apache",
        extensions: ["azw"]
      },
      "application/vnd.amazon.mobi8-ebook": {
        source: "iana"
      },
      "application/vnd.americandynamics.acc": {
        source: "iana",
        extensions: ["acc"]
      },
      "application/vnd.amiga.ami": {
        source: "iana",
        extensions: ["ami"]
      },
      "application/vnd.amundsen.maze+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.android.ota": {
        source: "iana"
      },
      "application/vnd.android.package-archive": {
        source: "apache",
        compressible: false,
        extensions: ["apk"]
      },
      "application/vnd.anki": {
        source: "iana"
      },
      "application/vnd.anser-web-certificate-issue-initiation": {
        source: "iana",
        extensions: ["cii"]
      },
      "application/vnd.anser-web-funds-transfer-initiation": {
        source: "apache",
        extensions: ["fti"]
      },
      "application/vnd.antix.game-component": {
        source: "iana",
        extensions: ["atx"]
      },
      "application/vnd.apache.arrow.file": {
        source: "iana"
      },
      "application/vnd.apache.arrow.stream": {
        source: "iana"
      },
      "application/vnd.apache.thrift.binary": {
        source: "iana"
      },
      "application/vnd.apache.thrift.compact": {
        source: "iana"
      },
      "application/vnd.apache.thrift.json": {
        source: "iana"
      },
      "application/vnd.api+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.aplextor.warrp+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.apothekende.reservation+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.apple.installer+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mpkg"]
      },
      "application/vnd.apple.keynote": {
        source: "iana",
        extensions: ["key"]
      },
      "application/vnd.apple.mpegurl": {
        source: "iana",
        extensions: ["m3u8"]
      },
      "application/vnd.apple.numbers": {
        source: "iana",
        extensions: ["numbers"]
      },
      "application/vnd.apple.pages": {
        source: "iana",
        extensions: ["pages"]
      },
      "application/vnd.apple.pkpass": {
        compressible: false,
        extensions: ["pkpass"]
      },
      "application/vnd.arastra.swi": {
        source: "iana"
      },
      "application/vnd.aristanetworks.swi": {
        source: "iana",
        extensions: ["swi"]
      },
      "application/vnd.artisan+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.artsquare": {
        source: "iana"
      },
      "application/vnd.astraea-software.iota": {
        source: "iana",
        extensions: ["iota"]
      },
      "application/vnd.audiograph": {
        source: "iana",
        extensions: ["aep"]
      },
      "application/vnd.autopackage": {
        source: "iana"
      },
      "application/vnd.avalon+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.avistar+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.balsamiq.bmml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["bmml"]
      },
      "application/vnd.balsamiq.bmpr": {
        source: "iana"
      },
      "application/vnd.banana-accounting": {
        source: "iana"
      },
      "application/vnd.bbf.usp.error": {
        source: "iana"
      },
      "application/vnd.bbf.usp.msg": {
        source: "iana"
      },
      "application/vnd.bbf.usp.msg+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.bekitzur-stech+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.bint.med-content": {
        source: "iana"
      },
      "application/vnd.biopax.rdf+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.blink-idb-value-wrapper": {
        source: "iana"
      },
      "application/vnd.blueice.multipass": {
        source: "iana",
        extensions: ["mpm"]
      },
      "application/vnd.bluetooth.ep.oob": {
        source: "iana"
      },
      "application/vnd.bluetooth.le.oob": {
        source: "iana"
      },
      "application/vnd.bmi": {
        source: "iana",
        extensions: ["bmi"]
      },
      "application/vnd.bpf": {
        source: "iana"
      },
      "application/vnd.bpf3": {
        source: "iana"
      },
      "application/vnd.businessobjects": {
        source: "iana",
        extensions: ["rep"]
      },
      "application/vnd.byu.uapi+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.cab-jscript": {
        source: "iana"
      },
      "application/vnd.canon-cpdl": {
        source: "iana"
      },
      "application/vnd.canon-lips": {
        source: "iana"
      },
      "application/vnd.capasystems-pg+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.cendio.thinlinc.clientconf": {
        source: "iana"
      },
      "application/vnd.century-systems.tcp_stream": {
        source: "iana"
      },
      "application/vnd.chemdraw+xml": {
        source: "iana",
        compressible: true,
        extensions: ["cdxml"]
      },
      "application/vnd.chess-pgn": {
        source: "iana"
      },
      "application/vnd.chipnuts.karaoke-mmd": {
        source: "iana",
        extensions: ["mmd"]
      },
      "application/vnd.ciedi": {
        source: "iana"
      },
      "application/vnd.cinderella": {
        source: "iana",
        extensions: ["cdy"]
      },
      "application/vnd.cirpack.isdn-ext": {
        source: "iana"
      },
      "application/vnd.citationstyles.style+xml": {
        source: "iana",
        compressible: true,
        extensions: ["csl"]
      },
      "application/vnd.claymore": {
        source: "iana",
        extensions: ["cla"]
      },
      "application/vnd.cloanto.rp9": {
        source: "iana",
        extensions: ["rp9"]
      },
      "application/vnd.clonk.c4group": {
        source: "iana",
        extensions: ["c4g", "c4d", "c4f", "c4p", "c4u"]
      },
      "application/vnd.cluetrust.cartomobile-config": {
        source: "iana",
        extensions: ["c11amc"]
      },
      "application/vnd.cluetrust.cartomobile-config-pkg": {
        source: "iana",
        extensions: ["c11amz"]
      },
      "application/vnd.coffeescript": {
        source: "iana"
      },
      "application/vnd.collabio.xodocuments.document": {
        source: "iana"
      },
      "application/vnd.collabio.xodocuments.document-template": {
        source: "iana"
      },
      "application/vnd.collabio.xodocuments.presentation": {
        source: "iana"
      },
      "application/vnd.collabio.xodocuments.presentation-template": {
        source: "iana"
      },
      "application/vnd.collabio.xodocuments.spreadsheet": {
        source: "iana"
      },
      "application/vnd.collabio.xodocuments.spreadsheet-template": {
        source: "iana"
      },
      "application/vnd.collection+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.collection.doc+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.collection.next+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.comicbook+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.comicbook-rar": {
        source: "iana"
      },
      "application/vnd.commerce-battelle": {
        source: "iana"
      },
      "application/vnd.commonspace": {
        source: "iana",
        extensions: ["csp"]
      },
      "application/vnd.contact.cmsg": {
        source: "iana",
        extensions: ["cdbcmsg"]
      },
      "application/vnd.coreos.ignition+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.cosmocaller": {
        source: "iana",
        extensions: ["cmc"]
      },
      "application/vnd.crick.clicker": {
        source: "iana",
        extensions: ["clkx"]
      },
      "application/vnd.crick.clicker.keyboard": {
        source: "iana",
        extensions: ["clkk"]
      },
      "application/vnd.crick.clicker.palette": {
        source: "iana",
        extensions: ["clkp"]
      },
      "application/vnd.crick.clicker.template": {
        source: "iana",
        extensions: ["clkt"]
      },
      "application/vnd.crick.clicker.wordbank": {
        source: "iana",
        extensions: ["clkw"]
      },
      "application/vnd.criticaltools.wbs+xml": {
        source: "iana",
        compressible: true,
        extensions: ["wbs"]
      },
      "application/vnd.cryptii.pipe+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.crypto-shade-file": {
        source: "iana"
      },
      "application/vnd.cryptomator.encrypted": {
        source: "iana"
      },
      "application/vnd.cryptomator.vault": {
        source: "iana"
      },
      "application/vnd.ctc-posml": {
        source: "iana",
        extensions: ["pml"]
      },
      "application/vnd.ctct.ws+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.cups-pdf": {
        source: "iana"
      },
      "application/vnd.cups-postscript": {
        source: "iana"
      },
      "application/vnd.cups-ppd": {
        source: "iana",
        extensions: ["ppd"]
      },
      "application/vnd.cups-raster": {
        source: "iana"
      },
      "application/vnd.cups-raw": {
        source: "iana"
      },
      "application/vnd.curl": {
        source: "iana"
      },
      "application/vnd.curl.car": {
        source: "apache",
        extensions: ["car"]
      },
      "application/vnd.curl.pcurl": {
        source: "apache",
        extensions: ["pcurl"]
      },
      "application/vnd.cyan.dean.root+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.cybank": {
        source: "iana"
      },
      "application/vnd.cyclonedx+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.cyclonedx+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.d2l.coursepackage1p0+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.d3m-dataset": {
        source: "iana"
      },
      "application/vnd.d3m-problem": {
        source: "iana"
      },
      "application/vnd.dart": {
        source: "iana",
        compressible: true,
        extensions: ["dart"]
      },
      "application/vnd.data-vision.rdz": {
        source: "iana",
        extensions: ["rdz"]
      },
      "application/vnd.datapackage+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dataresource+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dbf": {
        source: "iana",
        extensions: ["dbf"]
      },
      "application/vnd.debian.binary-package": {
        source: "iana"
      },
      "application/vnd.dece.data": {
        source: "iana",
        extensions: ["uvf", "uvvf", "uvd", "uvvd"]
      },
      "application/vnd.dece.ttml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["uvt", "uvvt"]
      },
      "application/vnd.dece.unspecified": {
        source: "iana",
        extensions: ["uvx", "uvvx"]
      },
      "application/vnd.dece.zip": {
        source: "iana",
        extensions: ["uvz", "uvvz"]
      },
      "application/vnd.denovo.fcselayout-link": {
        source: "iana",
        extensions: ["fe_launch"]
      },
      "application/vnd.desmume.movie": {
        source: "iana"
      },
      "application/vnd.dir-bi.plate-dl-nosuffix": {
        source: "iana"
      },
      "application/vnd.dm.delegation+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dna": {
        source: "iana",
        extensions: ["dna"]
      },
      "application/vnd.document+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dolby.mlp": {
        source: "apache",
        extensions: ["mlp"]
      },
      "application/vnd.dolby.mobile.1": {
        source: "iana"
      },
      "application/vnd.dolby.mobile.2": {
        source: "iana"
      },
      "application/vnd.doremir.scorecloud-binary-document": {
        source: "iana"
      },
      "application/vnd.dpgraph": {
        source: "iana",
        extensions: ["dpg"]
      },
      "application/vnd.dreamfactory": {
        source: "iana",
        extensions: ["dfac"]
      },
      "application/vnd.drive+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ds-keypoint": {
        source: "apache",
        extensions: ["kpxx"]
      },
      "application/vnd.dtg.local": {
        source: "iana"
      },
      "application/vnd.dtg.local.flash": {
        source: "iana"
      },
      "application/vnd.dtg.local.html": {
        source: "iana"
      },
      "application/vnd.dvb.ait": {
        source: "iana",
        extensions: ["ait"]
      },
      "application/vnd.dvb.dvbisl+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dvb.dvbj": {
        source: "iana"
      },
      "application/vnd.dvb.esgcontainer": {
        source: "iana"
      },
      "application/vnd.dvb.ipdcdftnotifaccess": {
        source: "iana"
      },
      "application/vnd.dvb.ipdcesgaccess": {
        source: "iana"
      },
      "application/vnd.dvb.ipdcesgaccess2": {
        source: "iana"
      },
      "application/vnd.dvb.ipdcesgpdd": {
        source: "iana"
      },
      "application/vnd.dvb.ipdcroaming": {
        source: "iana"
      },
      "application/vnd.dvb.iptv.alfec-base": {
        source: "iana"
      },
      "application/vnd.dvb.iptv.alfec-enhancement": {
        source: "iana"
      },
      "application/vnd.dvb.notif-aggregate-root+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dvb.notif-container+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dvb.notif-generic+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dvb.notif-ia-msglist+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dvb.notif-ia-registration-request+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dvb.notif-ia-registration-response+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dvb.notif-init+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.dvb.pfr": {
        source: "iana"
      },
      "application/vnd.dvb.service": {
        source: "iana",
        extensions: ["svc"]
      },
      "application/vnd.dxr": {
        source: "iana"
      },
      "application/vnd.dynageo": {
        source: "iana",
        extensions: ["geo"]
      },
      "application/vnd.dzr": {
        source: "iana"
      },
      "application/vnd.easykaraoke.cdgdownload": {
        source: "iana"
      },
      "application/vnd.ecdis-update": {
        source: "iana"
      },
      "application/vnd.ecip.rlp": {
        source: "iana"
      },
      "application/vnd.eclipse.ditto+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ecowin.chart": {
        source: "iana",
        extensions: ["mag"]
      },
      "application/vnd.ecowin.filerequest": {
        source: "iana"
      },
      "application/vnd.ecowin.fileupdate": {
        source: "iana"
      },
      "application/vnd.ecowin.series": {
        source: "iana"
      },
      "application/vnd.ecowin.seriesrequest": {
        source: "iana"
      },
      "application/vnd.ecowin.seriesupdate": {
        source: "iana"
      },
      "application/vnd.efi.img": {
        source: "iana"
      },
      "application/vnd.efi.iso": {
        source: "iana"
      },
      "application/vnd.emclient.accessrequest+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.enliven": {
        source: "iana",
        extensions: ["nml"]
      },
      "application/vnd.enphase.envoy": {
        source: "iana"
      },
      "application/vnd.eprints.data+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.epson.esf": {
        source: "iana",
        extensions: ["esf"]
      },
      "application/vnd.epson.msf": {
        source: "iana",
        extensions: ["msf"]
      },
      "application/vnd.epson.quickanime": {
        source: "iana",
        extensions: ["qam"]
      },
      "application/vnd.epson.salt": {
        source: "iana",
        extensions: ["slt"]
      },
      "application/vnd.epson.ssf": {
        source: "iana",
        extensions: ["ssf"]
      },
      "application/vnd.ericsson.quickcall": {
        source: "iana"
      },
      "application/vnd.espass-espass+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.eszigno3+xml": {
        source: "iana",
        compressible: true,
        extensions: ["es3", "et3"]
      },
      "application/vnd.etsi.aoc+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.asic-e+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.etsi.asic-s+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.etsi.cug+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvcommand+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvdiscovery+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvprofile+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvsad-bc+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvsad-cod+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvsad-npvr+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvservice+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvsync+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.iptvueprofile+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.mcid+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.mheg5": {
        source: "iana"
      },
      "application/vnd.etsi.overload-control-policy-dataset+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.pstn+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.sci+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.simservs+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.timestamp-token": {
        source: "iana"
      },
      "application/vnd.etsi.tsl+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.etsi.tsl.der": {
        source: "iana"
      },
      "application/vnd.eu.kasparian.car+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.eudora.data": {
        source: "iana"
      },
      "application/vnd.evolv.ecig.profile": {
        source: "iana"
      },
      "application/vnd.evolv.ecig.settings": {
        source: "iana"
      },
      "application/vnd.evolv.ecig.theme": {
        source: "iana"
      },
      "application/vnd.exstream-empower+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.exstream-package": {
        source: "iana"
      },
      "application/vnd.ezpix-album": {
        source: "iana",
        extensions: ["ez2"]
      },
      "application/vnd.ezpix-package": {
        source: "iana",
        extensions: ["ez3"]
      },
      "application/vnd.f-secure.mobile": {
        source: "iana"
      },
      "application/vnd.familysearch.gedcom+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.fastcopy-disk-image": {
        source: "iana"
      },
      "application/vnd.fdf": {
        source: "iana",
        extensions: ["fdf"]
      },
      "application/vnd.fdsn.mseed": {
        source: "iana",
        extensions: ["mseed"]
      },
      "application/vnd.fdsn.seed": {
        source: "iana",
        extensions: ["seed", "dataless"]
      },
      "application/vnd.ffsns": {
        source: "iana"
      },
      "application/vnd.ficlab.flb+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.filmit.zfc": {
        source: "iana"
      },
      "application/vnd.fints": {
        source: "iana"
      },
      "application/vnd.firemonkeys.cloudcell": {
        source: "iana"
      },
      "application/vnd.flographit": {
        source: "iana",
        extensions: ["gph"]
      },
      "application/vnd.fluxtime.clip": {
        source: "iana",
        extensions: ["ftc"]
      },
      "application/vnd.font-fontforge-sfd": {
        source: "iana"
      },
      "application/vnd.framemaker": {
        source: "iana",
        extensions: ["fm", "frame", "maker", "book"]
      },
      "application/vnd.frogans.fnc": {
        source: "iana",
        extensions: ["fnc"]
      },
      "application/vnd.frogans.ltf": {
        source: "iana",
        extensions: ["ltf"]
      },
      "application/vnd.fsc.weblaunch": {
        source: "iana",
        extensions: ["fsc"]
      },
      "application/vnd.fujifilm.fb.docuworks": {
        source: "iana"
      },
      "application/vnd.fujifilm.fb.docuworks.binder": {
        source: "iana"
      },
      "application/vnd.fujifilm.fb.docuworks.container": {
        source: "iana"
      },
      "application/vnd.fujifilm.fb.jfi+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.fujitsu.oasys": {
        source: "iana",
        extensions: ["oas"]
      },
      "application/vnd.fujitsu.oasys2": {
        source: "iana",
        extensions: ["oa2"]
      },
      "application/vnd.fujitsu.oasys3": {
        source: "iana",
        extensions: ["oa3"]
      },
      "application/vnd.fujitsu.oasysgp": {
        source: "iana",
        extensions: ["fg5"]
      },
      "application/vnd.fujitsu.oasysprs": {
        source: "iana",
        extensions: ["bh2"]
      },
      "application/vnd.fujixerox.art-ex": {
        source: "iana"
      },
      "application/vnd.fujixerox.art4": {
        source: "iana"
      },
      "application/vnd.fujixerox.ddd": {
        source: "iana",
        extensions: ["ddd"]
      },
      "application/vnd.fujixerox.docuworks": {
        source: "iana",
        extensions: ["xdw"]
      },
      "application/vnd.fujixerox.docuworks.binder": {
        source: "iana",
        extensions: ["xbd"]
      },
      "application/vnd.fujixerox.docuworks.container": {
        source: "iana"
      },
      "application/vnd.fujixerox.hbpl": {
        source: "iana"
      },
      "application/vnd.fut-misnet": {
        source: "iana"
      },
      "application/vnd.futoin+cbor": {
        source: "iana"
      },
      "application/vnd.futoin+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.fuzzysheet": {
        source: "iana",
        extensions: ["fzs"]
      },
      "application/vnd.genomatix.tuxedo": {
        source: "iana",
        extensions: ["txd"]
      },
      "application/vnd.gentics.grd+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.geo+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.geocube+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.geogebra.file": {
        source: "iana",
        extensions: ["ggb"]
      },
      "application/vnd.geogebra.slides": {
        source: "iana"
      },
      "application/vnd.geogebra.tool": {
        source: "iana",
        extensions: ["ggt"]
      },
      "application/vnd.geometry-explorer": {
        source: "iana",
        extensions: ["gex", "gre"]
      },
      "application/vnd.geonext": {
        source: "iana",
        extensions: ["gxt"]
      },
      "application/vnd.geoplan": {
        source: "iana",
        extensions: ["g2w"]
      },
      "application/vnd.geospace": {
        source: "iana",
        extensions: ["g3w"]
      },
      "application/vnd.gerber": {
        source: "iana"
      },
      "application/vnd.globalplatform.card-content-mgt": {
        source: "iana"
      },
      "application/vnd.globalplatform.card-content-mgt-response": {
        source: "iana"
      },
      "application/vnd.gmx": {
        source: "iana",
        extensions: ["gmx"]
      },
      "application/vnd.google-apps.document": {
        compressible: false,
        extensions: ["gdoc"]
      },
      "application/vnd.google-apps.presentation": {
        compressible: false,
        extensions: ["gslides"]
      },
      "application/vnd.google-apps.spreadsheet": {
        compressible: false,
        extensions: ["gsheet"]
      },
      "application/vnd.google-earth.kml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["kml"]
      },
      "application/vnd.google-earth.kmz": {
        source: "iana",
        compressible: false,
        extensions: ["kmz"]
      },
      "application/vnd.gov.sk.e-form+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.gov.sk.e-form+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.gov.sk.xmldatacontainer+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.grafeq": {
        source: "iana",
        extensions: ["gqf", "gqs"]
      },
      "application/vnd.gridmp": {
        source: "iana"
      },
      "application/vnd.groove-account": {
        source: "iana",
        extensions: ["gac"]
      },
      "application/vnd.groove-help": {
        source: "iana",
        extensions: ["ghf"]
      },
      "application/vnd.groove-identity-message": {
        source: "iana",
        extensions: ["gim"]
      },
      "application/vnd.groove-injector": {
        source: "iana",
        extensions: ["grv"]
      },
      "application/vnd.groove-tool-message": {
        source: "iana",
        extensions: ["gtm"]
      },
      "application/vnd.groove-tool-template": {
        source: "iana",
        extensions: ["tpl"]
      },
      "application/vnd.groove-vcard": {
        source: "iana",
        extensions: ["vcg"]
      },
      "application/vnd.hal+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.hal+xml": {
        source: "iana",
        compressible: true,
        extensions: ["hal"]
      },
      "application/vnd.handheld-entertainment+xml": {
        source: "iana",
        compressible: true,
        extensions: ["zmm"]
      },
      "application/vnd.hbci": {
        source: "iana",
        extensions: ["hbci"]
      },
      "application/vnd.hc+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.hcl-bireports": {
        source: "iana"
      },
      "application/vnd.hdt": {
        source: "iana"
      },
      "application/vnd.heroku+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.hhe.lesson-player": {
        source: "iana",
        extensions: ["les"]
      },
      "application/vnd.hl7cda+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/vnd.hl7v2+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/vnd.hp-hpgl": {
        source: "iana",
        extensions: ["hpgl"]
      },
      "application/vnd.hp-hpid": {
        source: "iana",
        extensions: ["hpid"]
      },
      "application/vnd.hp-hps": {
        source: "iana",
        extensions: ["hps"]
      },
      "application/vnd.hp-jlyt": {
        source: "iana",
        extensions: ["jlt"]
      },
      "application/vnd.hp-pcl": {
        source: "iana",
        extensions: ["pcl"]
      },
      "application/vnd.hp-pclxl": {
        source: "iana",
        extensions: ["pclxl"]
      },
      "application/vnd.httphone": {
        source: "iana"
      },
      "application/vnd.hydrostatix.sof-data": {
        source: "iana",
        extensions: ["sfd-hdstx"]
      },
      "application/vnd.hyper+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.hyper-item+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.hyperdrive+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.hzn-3d-crossword": {
        source: "iana"
      },
      "application/vnd.ibm.afplinedata": {
        source: "iana"
      },
      "application/vnd.ibm.electronic-media": {
        source: "iana"
      },
      "application/vnd.ibm.minipay": {
        source: "iana",
        extensions: ["mpy"]
      },
      "application/vnd.ibm.modcap": {
        source: "iana",
        extensions: ["afp", "listafp", "list3820"]
      },
      "application/vnd.ibm.rights-management": {
        source: "iana",
        extensions: ["irm"]
      },
      "application/vnd.ibm.secure-container": {
        source: "iana",
        extensions: ["sc"]
      },
      "application/vnd.iccprofile": {
        source: "iana",
        extensions: ["icc", "icm"]
      },
      "application/vnd.ieee.1905": {
        source: "iana"
      },
      "application/vnd.igloader": {
        source: "iana",
        extensions: ["igl"]
      },
      "application/vnd.imagemeter.folder+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.imagemeter.image+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.immervision-ivp": {
        source: "iana",
        extensions: ["ivp"]
      },
      "application/vnd.immervision-ivu": {
        source: "iana",
        extensions: ["ivu"]
      },
      "application/vnd.ims.imsccv1p1": {
        source: "iana"
      },
      "application/vnd.ims.imsccv1p2": {
        source: "iana"
      },
      "application/vnd.ims.imsccv1p3": {
        source: "iana"
      },
      "application/vnd.ims.lis.v2.result+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ims.lti.v2.toolconsumerprofile+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ims.lti.v2.toolproxy+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ims.lti.v2.toolproxy.id+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ims.lti.v2.toolsettings+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ims.lti.v2.toolsettings.simple+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.informedcontrol.rms+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.informix-visionary": {
        source: "iana"
      },
      "application/vnd.infotech.project": {
        source: "iana"
      },
      "application/vnd.infotech.project+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.innopath.wamp.notification": {
        source: "iana"
      },
      "application/vnd.insors.igm": {
        source: "iana",
        extensions: ["igm"]
      },
      "application/vnd.intercon.formnet": {
        source: "iana",
        extensions: ["xpw", "xpx"]
      },
      "application/vnd.intergeo": {
        source: "iana",
        extensions: ["i2g"]
      },
      "application/vnd.intertrust.digibox": {
        source: "iana"
      },
      "application/vnd.intertrust.nncp": {
        source: "iana"
      },
      "application/vnd.intu.qbo": {
        source: "iana",
        extensions: ["qbo"]
      },
      "application/vnd.intu.qfx": {
        source: "iana",
        extensions: ["qfx"]
      },
      "application/vnd.iptc.g2.catalogitem+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.iptc.g2.conceptitem+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.iptc.g2.knowledgeitem+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.iptc.g2.newsitem+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.iptc.g2.newsmessage+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.iptc.g2.packageitem+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.iptc.g2.planningitem+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ipunplugged.rcprofile": {
        source: "iana",
        extensions: ["rcprofile"]
      },
      "application/vnd.irepository.package+xml": {
        source: "iana",
        compressible: true,
        extensions: ["irp"]
      },
      "application/vnd.is-xpr": {
        source: "iana",
        extensions: ["xpr"]
      },
      "application/vnd.isac.fcs": {
        source: "iana",
        extensions: ["fcs"]
      },
      "application/vnd.iso11783-10+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.jam": {
        source: "iana",
        extensions: ["jam"]
      },
      "application/vnd.japannet-directory-service": {
        source: "iana"
      },
      "application/vnd.japannet-jpnstore-wakeup": {
        source: "iana"
      },
      "application/vnd.japannet-payment-wakeup": {
        source: "iana"
      },
      "application/vnd.japannet-registration": {
        source: "iana"
      },
      "application/vnd.japannet-registration-wakeup": {
        source: "iana"
      },
      "application/vnd.japannet-setstore-wakeup": {
        source: "iana"
      },
      "application/vnd.japannet-verification": {
        source: "iana"
      },
      "application/vnd.japannet-verification-wakeup": {
        source: "iana"
      },
      "application/vnd.jcp.javame.midlet-rms": {
        source: "iana",
        extensions: ["rms"]
      },
      "application/vnd.jisp": {
        source: "iana",
        extensions: ["jisp"]
      },
      "application/vnd.joost.joda-archive": {
        source: "iana",
        extensions: ["joda"]
      },
      "application/vnd.jsk.isdn-ngn": {
        source: "iana"
      },
      "application/vnd.kahootz": {
        source: "iana",
        extensions: ["ktz", "ktr"]
      },
      "application/vnd.kde.karbon": {
        source: "iana",
        extensions: ["karbon"]
      },
      "application/vnd.kde.kchart": {
        source: "iana",
        extensions: ["chrt"]
      },
      "application/vnd.kde.kformula": {
        source: "iana",
        extensions: ["kfo"]
      },
      "application/vnd.kde.kivio": {
        source: "iana",
        extensions: ["flw"]
      },
      "application/vnd.kde.kontour": {
        source: "iana",
        extensions: ["kon"]
      },
      "application/vnd.kde.kpresenter": {
        source: "iana",
        extensions: ["kpr", "kpt"]
      },
      "application/vnd.kde.kspread": {
        source: "iana",
        extensions: ["ksp"]
      },
      "application/vnd.kde.kword": {
        source: "iana",
        extensions: ["kwd", "kwt"]
      },
      "application/vnd.kenameaapp": {
        source: "iana",
        extensions: ["htke"]
      },
      "application/vnd.kidspiration": {
        source: "iana",
        extensions: ["kia"]
      },
      "application/vnd.kinar": {
        source: "iana",
        extensions: ["kne", "knp"]
      },
      "application/vnd.koan": {
        source: "iana",
        extensions: ["skp", "skd", "skt", "skm"]
      },
      "application/vnd.kodak-descriptor": {
        source: "iana",
        extensions: ["sse"]
      },
      "application/vnd.las": {
        source: "iana"
      },
      "application/vnd.las.las+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.las.las+xml": {
        source: "iana",
        compressible: true,
        extensions: ["lasxml"]
      },
      "application/vnd.laszip": {
        source: "iana"
      },
      "application/vnd.leap+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.liberty-request+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.llamagraphics.life-balance.desktop": {
        source: "iana",
        extensions: ["lbd"]
      },
      "application/vnd.llamagraphics.life-balance.exchange+xml": {
        source: "iana",
        compressible: true,
        extensions: ["lbe"]
      },
      "application/vnd.logipipe.circuit+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.loom": {
        source: "iana"
      },
      "application/vnd.lotus-1-2-3": {
        source: "iana",
        extensions: ["123"]
      },
      "application/vnd.lotus-approach": {
        source: "iana",
        extensions: ["apr"]
      },
      "application/vnd.lotus-freelance": {
        source: "iana",
        extensions: ["pre"]
      },
      "application/vnd.lotus-notes": {
        source: "iana",
        extensions: ["nsf"]
      },
      "application/vnd.lotus-organizer": {
        source: "iana",
        extensions: ["org"]
      },
      "application/vnd.lotus-screencam": {
        source: "iana",
        extensions: ["scm"]
      },
      "application/vnd.lotus-wordpro": {
        source: "iana",
        extensions: ["lwp"]
      },
      "application/vnd.macports.portpkg": {
        source: "iana",
        extensions: ["portpkg"]
      },
      "application/vnd.mapbox-vector-tile": {
        source: "iana",
        extensions: ["mvt"]
      },
      "application/vnd.marlin.drm.actiontoken+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.marlin.drm.conftoken+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.marlin.drm.license+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.marlin.drm.mdcf": {
        source: "iana"
      },
      "application/vnd.mason+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.maxar.archive.3tz+zip": {
        source: "iana",
        compressible: false
      },
      "application/vnd.maxmind.maxmind-db": {
        source: "iana"
      },
      "application/vnd.mcd": {
        source: "iana",
        extensions: ["mcd"]
      },
      "application/vnd.medcalcdata": {
        source: "iana",
        extensions: ["mc1"]
      },
      "application/vnd.mediastation.cdkey": {
        source: "iana",
        extensions: ["cdkey"]
      },
      "application/vnd.meridian-slingshot": {
        source: "iana"
      },
      "application/vnd.mfer": {
        source: "iana",
        extensions: ["mwf"]
      },
      "application/vnd.mfmp": {
        source: "iana",
        extensions: ["mfm"]
      },
      "application/vnd.micro+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.micrografx.flo": {
        source: "iana",
        extensions: ["flo"]
      },
      "application/vnd.micrografx.igx": {
        source: "iana",
        extensions: ["igx"]
      },
      "application/vnd.microsoft.portable-executable": {
        source: "iana"
      },
      "application/vnd.microsoft.windows.thumbnail-cache": {
        source: "iana"
      },
      "application/vnd.miele+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.mif": {
        source: "iana",
        extensions: ["mif"]
      },
      "application/vnd.minisoft-hp3000-save": {
        source: "iana"
      },
      "application/vnd.mitsubishi.misty-guard.trustweb": {
        source: "iana"
      },
      "application/vnd.mobius.daf": {
        source: "iana",
        extensions: ["daf"]
      },
      "application/vnd.mobius.dis": {
        source: "iana",
        extensions: ["dis"]
      },
      "application/vnd.mobius.mbk": {
        source: "iana",
        extensions: ["mbk"]
      },
      "application/vnd.mobius.mqy": {
        source: "iana",
        extensions: ["mqy"]
      },
      "application/vnd.mobius.msl": {
        source: "iana",
        extensions: ["msl"]
      },
      "application/vnd.mobius.plc": {
        source: "iana",
        extensions: ["plc"]
      },
      "application/vnd.mobius.txf": {
        source: "iana",
        extensions: ["txf"]
      },
      "application/vnd.mophun.application": {
        source: "iana",
        extensions: ["mpn"]
      },
      "application/vnd.mophun.certificate": {
        source: "iana",
        extensions: ["mpc"]
      },
      "application/vnd.motorola.flexsuite": {
        source: "iana"
      },
      "application/vnd.motorola.flexsuite.adsi": {
        source: "iana"
      },
      "application/vnd.motorola.flexsuite.fis": {
        source: "iana"
      },
      "application/vnd.motorola.flexsuite.gotap": {
        source: "iana"
      },
      "application/vnd.motorola.flexsuite.kmr": {
        source: "iana"
      },
      "application/vnd.motorola.flexsuite.ttc": {
        source: "iana"
      },
      "application/vnd.motorola.flexsuite.wem": {
        source: "iana"
      },
      "application/vnd.motorola.iprm": {
        source: "iana"
      },
      "application/vnd.mozilla.xul+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xul"]
      },
      "application/vnd.ms-3mfdocument": {
        source: "iana"
      },
      "application/vnd.ms-artgalry": {
        source: "iana",
        extensions: ["cil"]
      },
      "application/vnd.ms-asf": {
        source: "iana"
      },
      "application/vnd.ms-cab-compressed": {
        source: "iana",
        extensions: ["cab"]
      },
      "application/vnd.ms-color.iccprofile": {
        source: "apache"
      },
      "application/vnd.ms-excel": {
        source: "iana",
        compressible: false,
        extensions: ["xls", "xlm", "xla", "xlc", "xlt", "xlw"]
      },
      "application/vnd.ms-excel.addin.macroenabled.12": {
        source: "iana",
        extensions: ["xlam"]
      },
      "application/vnd.ms-excel.sheet.binary.macroenabled.12": {
        source: "iana",
        extensions: ["xlsb"]
      },
      "application/vnd.ms-excel.sheet.macroenabled.12": {
        source: "iana",
        extensions: ["xlsm"]
      },
      "application/vnd.ms-excel.template.macroenabled.12": {
        source: "iana",
        extensions: ["xltm"]
      },
      "application/vnd.ms-fontobject": {
        source: "iana",
        compressible: true,
        extensions: ["eot"]
      },
      "application/vnd.ms-htmlhelp": {
        source: "iana",
        extensions: ["chm"]
      },
      "application/vnd.ms-ims": {
        source: "iana",
        extensions: ["ims"]
      },
      "application/vnd.ms-lrm": {
        source: "iana",
        extensions: ["lrm"]
      },
      "application/vnd.ms-office.activex+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ms-officetheme": {
        source: "iana",
        extensions: ["thmx"]
      },
      "application/vnd.ms-opentype": {
        source: "apache",
        compressible: true
      },
      "application/vnd.ms-outlook": {
        compressible: false,
        extensions: ["msg"]
      },
      "application/vnd.ms-package.obfuscated-opentype": {
        source: "apache"
      },
      "application/vnd.ms-pki.seccat": {
        source: "apache",
        extensions: ["cat"]
      },
      "application/vnd.ms-pki.stl": {
        source: "apache",
        extensions: ["stl"]
      },
      "application/vnd.ms-playready.initiator+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ms-powerpoint": {
        source: "iana",
        compressible: false,
        extensions: ["ppt", "pps", "pot"]
      },
      "application/vnd.ms-powerpoint.addin.macroenabled.12": {
        source: "iana",
        extensions: ["ppam"]
      },
      "application/vnd.ms-powerpoint.presentation.macroenabled.12": {
        source: "iana",
        extensions: ["pptm"]
      },
      "application/vnd.ms-powerpoint.slide.macroenabled.12": {
        source: "iana",
        extensions: ["sldm"]
      },
      "application/vnd.ms-powerpoint.slideshow.macroenabled.12": {
        source: "iana",
        extensions: ["ppsm"]
      },
      "application/vnd.ms-powerpoint.template.macroenabled.12": {
        source: "iana",
        extensions: ["potm"]
      },
      "application/vnd.ms-printdevicecapabilities+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ms-printing.printticket+xml": {
        source: "apache",
        compressible: true
      },
      "application/vnd.ms-printschematicket+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ms-project": {
        source: "iana",
        extensions: ["mpp", "mpt"]
      },
      "application/vnd.ms-tnef": {
        source: "iana"
      },
      "application/vnd.ms-windows.devicepairing": {
        source: "iana"
      },
      "application/vnd.ms-windows.nwprinting.oob": {
        source: "iana"
      },
      "application/vnd.ms-windows.printerpairing": {
        source: "iana"
      },
      "application/vnd.ms-windows.wsd.oob": {
        source: "iana"
      },
      "application/vnd.ms-wmdrm.lic-chlg-req": {
        source: "iana"
      },
      "application/vnd.ms-wmdrm.lic-resp": {
        source: "iana"
      },
      "application/vnd.ms-wmdrm.meter-chlg-req": {
        source: "iana"
      },
      "application/vnd.ms-wmdrm.meter-resp": {
        source: "iana"
      },
      "application/vnd.ms-word.document.macroenabled.12": {
        source: "iana",
        extensions: ["docm"]
      },
      "application/vnd.ms-word.template.macroenabled.12": {
        source: "iana",
        extensions: ["dotm"]
      },
      "application/vnd.ms-works": {
        source: "iana",
        extensions: ["wps", "wks", "wcm", "wdb"]
      },
      "application/vnd.ms-wpl": {
        source: "iana",
        extensions: ["wpl"]
      },
      "application/vnd.ms-xpsdocument": {
        source: "iana",
        compressible: false,
        extensions: ["xps"]
      },
      "application/vnd.msa-disk-image": {
        source: "iana"
      },
      "application/vnd.mseq": {
        source: "iana",
        extensions: ["mseq"]
      },
      "application/vnd.msign": {
        source: "iana"
      },
      "application/vnd.multiad.creator": {
        source: "iana"
      },
      "application/vnd.multiad.creator.cif": {
        source: "iana"
      },
      "application/vnd.music-niff": {
        source: "iana"
      },
      "application/vnd.musician": {
        source: "iana",
        extensions: ["mus"]
      },
      "application/vnd.muvee.style": {
        source: "iana",
        extensions: ["msty"]
      },
      "application/vnd.mynfc": {
        source: "iana",
        extensions: ["taglet"]
      },
      "application/vnd.nacamar.ybrid+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.ncd.control": {
        source: "iana"
      },
      "application/vnd.ncd.reference": {
        source: "iana"
      },
      "application/vnd.nearst.inv+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.nebumind.line": {
        source: "iana"
      },
      "application/vnd.nervana": {
        source: "iana"
      },
      "application/vnd.netfpx": {
        source: "iana"
      },
      "application/vnd.neurolanguage.nlu": {
        source: "iana",
        extensions: ["nlu"]
      },
      "application/vnd.nimn": {
        source: "iana"
      },
      "application/vnd.nintendo.nitro.rom": {
        source: "iana"
      },
      "application/vnd.nintendo.snes.rom": {
        source: "iana"
      },
      "application/vnd.nitf": {
        source: "iana",
        extensions: ["ntf", "nitf"]
      },
      "application/vnd.noblenet-directory": {
        source: "iana",
        extensions: ["nnd"]
      },
      "application/vnd.noblenet-sealer": {
        source: "iana",
        extensions: ["nns"]
      },
      "application/vnd.noblenet-web": {
        source: "iana",
        extensions: ["nnw"]
      },
      "application/vnd.nokia.catalogs": {
        source: "iana"
      },
      "application/vnd.nokia.conml+wbxml": {
        source: "iana"
      },
      "application/vnd.nokia.conml+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.nokia.iptv.config+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.nokia.isds-radio-presets": {
        source: "iana"
      },
      "application/vnd.nokia.landmark+wbxml": {
        source: "iana"
      },
      "application/vnd.nokia.landmark+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.nokia.landmarkcollection+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.nokia.n-gage.ac+xml": {
        source: "iana",
        compressible: true,
        extensions: ["ac"]
      },
      "application/vnd.nokia.n-gage.data": {
        source: "iana",
        extensions: ["ngdat"]
      },
      "application/vnd.nokia.n-gage.symbian.install": {
        source: "iana",
        extensions: ["n-gage"]
      },
      "application/vnd.nokia.ncd": {
        source: "iana"
      },
      "application/vnd.nokia.pcd+wbxml": {
        source: "iana"
      },
      "application/vnd.nokia.pcd+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.nokia.radio-preset": {
        source: "iana",
        extensions: ["rpst"]
      },
      "application/vnd.nokia.radio-presets": {
        source: "iana",
        extensions: ["rpss"]
      },
      "application/vnd.novadigm.edm": {
        source: "iana",
        extensions: ["edm"]
      },
      "application/vnd.novadigm.edx": {
        source: "iana",
        extensions: ["edx"]
      },
      "application/vnd.novadigm.ext": {
        source: "iana",
        extensions: ["ext"]
      },
      "application/vnd.ntt-local.content-share": {
        source: "iana"
      },
      "application/vnd.ntt-local.file-transfer": {
        source: "iana"
      },
      "application/vnd.ntt-local.ogw_remote-access": {
        source: "iana"
      },
      "application/vnd.ntt-local.sip-ta_remote": {
        source: "iana"
      },
      "application/vnd.ntt-local.sip-ta_tcp_stream": {
        source: "iana"
      },
      "application/vnd.oasis.opendocument.chart": {
        source: "iana",
        extensions: ["odc"]
      },
      "application/vnd.oasis.opendocument.chart-template": {
        source: "iana",
        extensions: ["otc"]
      },
      "application/vnd.oasis.opendocument.database": {
        source: "iana",
        extensions: ["odb"]
      },
      "application/vnd.oasis.opendocument.formula": {
        source: "iana",
        extensions: ["odf"]
      },
      "application/vnd.oasis.opendocument.formula-template": {
        source: "iana",
        extensions: ["odft"]
      },
      "application/vnd.oasis.opendocument.graphics": {
        source: "iana",
        compressible: false,
        extensions: ["odg"]
      },
      "application/vnd.oasis.opendocument.graphics-template": {
        source: "iana",
        extensions: ["otg"]
      },
      "application/vnd.oasis.opendocument.image": {
        source: "iana",
        extensions: ["odi"]
      },
      "application/vnd.oasis.opendocument.image-template": {
        source: "iana",
        extensions: ["oti"]
      },
      "application/vnd.oasis.opendocument.presentation": {
        source: "iana",
        compressible: false,
        extensions: ["odp"]
      },
      "application/vnd.oasis.opendocument.presentation-template": {
        source: "iana",
        extensions: ["otp"]
      },
      "application/vnd.oasis.opendocument.spreadsheet": {
        source: "iana",
        compressible: false,
        extensions: ["ods"]
      },
      "application/vnd.oasis.opendocument.spreadsheet-template": {
        source: "iana",
        extensions: ["ots"]
      },
      "application/vnd.oasis.opendocument.text": {
        source: "iana",
        compressible: false,
        extensions: ["odt"]
      },
      "application/vnd.oasis.opendocument.text-master": {
        source: "iana",
        extensions: ["odm"]
      },
      "application/vnd.oasis.opendocument.text-template": {
        source: "iana",
        extensions: ["ott"]
      },
      "application/vnd.oasis.opendocument.text-web": {
        source: "iana",
        extensions: ["oth"]
      },
      "application/vnd.obn": {
        source: "iana"
      },
      "application/vnd.ocf+cbor": {
        source: "iana"
      },
      "application/vnd.oci.image.manifest.v1+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oftn.l10n+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.contentaccessdownload+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.contentaccessstreaming+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.cspg-hexbinary": {
        source: "iana"
      },
      "application/vnd.oipf.dae.svg+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.dae.xhtml+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.mippvcontrolmessage+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.pae.gem": {
        source: "iana"
      },
      "application/vnd.oipf.spdiscovery+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.spdlist+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.ueprofile+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oipf.userprofile+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.olpc-sugar": {
        source: "iana",
        extensions: ["xo"]
      },
      "application/vnd.oma-scws-config": {
        source: "iana"
      },
      "application/vnd.oma-scws-http-request": {
        source: "iana"
      },
      "application/vnd.oma-scws-http-response": {
        source: "iana"
      },
      "application/vnd.oma.bcast.associated-procedure-parameter+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.bcast.drm-trigger+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.bcast.imd+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.bcast.ltkm": {
        source: "iana"
      },
      "application/vnd.oma.bcast.notification+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.bcast.provisioningtrigger": {
        source: "iana"
      },
      "application/vnd.oma.bcast.sgboot": {
        source: "iana"
      },
      "application/vnd.oma.bcast.sgdd+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.bcast.sgdu": {
        source: "iana"
      },
      "application/vnd.oma.bcast.simple-symbol-container": {
        source: "iana"
      },
      "application/vnd.oma.bcast.smartcard-trigger+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.bcast.sprov+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.bcast.stkm": {
        source: "iana"
      },
      "application/vnd.oma.cab-address-book+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.cab-feature-handler+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.cab-pcc+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.cab-subs-invite+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.cab-user-prefs+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.dcd": {
        source: "iana"
      },
      "application/vnd.oma.dcdc": {
        source: "iana"
      },
      "application/vnd.oma.dd2+xml": {
        source: "iana",
        compressible: true,
        extensions: ["dd2"]
      },
      "application/vnd.oma.drm.risd+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.group-usage-list+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.lwm2m+cbor": {
        source: "iana"
      },
      "application/vnd.oma.lwm2m+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.lwm2m+tlv": {
        source: "iana"
      },
      "application/vnd.oma.pal+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.poc.detailed-progress-report+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.poc.final-report+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.poc.groups+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.poc.invocation-descriptor+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.poc.optimized-progress-report+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.push": {
        source: "iana"
      },
      "application/vnd.oma.scidm.messages+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oma.xcap-directory+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.omads-email+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/vnd.omads-file+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/vnd.omads-folder+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/vnd.omaloc-supl-init": {
        source: "iana"
      },
      "application/vnd.onepager": {
        source: "iana"
      },
      "application/vnd.onepagertamp": {
        source: "iana"
      },
      "application/vnd.onepagertamx": {
        source: "iana"
      },
      "application/vnd.onepagertat": {
        source: "iana"
      },
      "application/vnd.onepagertatp": {
        source: "iana"
      },
      "application/vnd.onepagertatx": {
        source: "iana"
      },
      "application/vnd.openblox.game+xml": {
        source: "iana",
        compressible: true,
        extensions: ["obgx"]
      },
      "application/vnd.openblox.game-binary": {
        source: "iana"
      },
      "application/vnd.openeye.oeb": {
        source: "iana"
      },
      "application/vnd.openofficeorg.extension": {
        source: "apache",
        extensions: ["oxt"]
      },
      "application/vnd.openstreetmap.data+xml": {
        source: "iana",
        compressible: true,
        extensions: ["osm"]
      },
      "application/vnd.opentimestamps.ots": {
        source: "iana"
      },
      "application/vnd.openxmlformats-officedocument.custom-properties+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.customxmlproperties+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.drawing+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.drawingml.chart+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.drawingml.chartshapes+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.drawingml.diagramcolors+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.drawingml.diagramdata+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.drawingml.diagramlayout+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.drawingml.diagramstyle+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.extended-properties+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.commentauthors+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.comments+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.handoutmaster+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.notesmaster+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.notesslide+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.presentation": {
        source: "iana",
        compressible: false,
        extensions: ["pptx"]
      },
      "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.presprops+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.slide": {
        source: "iana",
        extensions: ["sldx"]
      },
      "application/vnd.openxmlformats-officedocument.presentationml.slide+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.slidelayout+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.slidemaster+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.slideshow": {
        source: "iana",
        extensions: ["ppsx"]
      },
      "application/vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.slideupdateinfo+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.tablestyles+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.tags+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.template": {
        source: "iana",
        extensions: ["potx"]
      },
      "application/vnd.openxmlformats-officedocument.presentationml.template.main+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.presentationml.viewprops+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.calcchain+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.connections+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.dialogsheet+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.externallink+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotcachedefinition+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotcacherecords+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.pivottable+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.querytable+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.revisionheaders+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.revisionlog+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedstrings+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {
        source: "iana",
        compressible: false,
        extensions: ["xlsx"]
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheetmetadata+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.tablesinglecells+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.template": {
        source: "iana",
        extensions: ["xltx"]
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.usernames+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.volatiledependencies+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.theme+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.themeoverride+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.vmldrawing": {
        source: "iana"
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
        source: "iana",
        compressible: false,
        extensions: ["docx"]
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document.glossary+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.fonttable+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.template": {
        source: "iana",
        extensions: ["dotx"]
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-officedocument.wordprocessingml.websettings+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-package.core-properties+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-package.digital-signature-xmlsignature+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.openxmlformats-package.relationships+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oracle.resource+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.orange.indata": {
        source: "iana"
      },
      "application/vnd.osa.netdeploy": {
        source: "iana"
      },
      "application/vnd.osgeo.mapguide.package": {
        source: "iana",
        extensions: ["mgp"]
      },
      "application/vnd.osgi.bundle": {
        source: "iana"
      },
      "application/vnd.osgi.dp": {
        source: "iana",
        extensions: ["dp"]
      },
      "application/vnd.osgi.subsystem": {
        source: "iana",
        extensions: ["esa"]
      },
      "application/vnd.otps.ct-kip+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.oxli.countgraph": {
        source: "iana"
      },
      "application/vnd.pagerduty+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.palm": {
        source: "iana",
        extensions: ["pdb", "pqa", "oprc"]
      },
      "application/vnd.panoply": {
        source: "iana"
      },
      "application/vnd.paos.xml": {
        source: "iana"
      },
      "application/vnd.patentdive": {
        source: "iana"
      },
      "application/vnd.patientecommsdoc": {
        source: "iana"
      },
      "application/vnd.pawaafile": {
        source: "iana",
        extensions: ["paw"]
      },
      "application/vnd.pcos": {
        source: "iana"
      },
      "application/vnd.pg.format": {
        source: "iana",
        extensions: ["str"]
      },
      "application/vnd.pg.osasli": {
        source: "iana",
        extensions: ["ei6"]
      },
      "application/vnd.piaccess.application-licence": {
        source: "iana"
      },
      "application/vnd.picsel": {
        source: "iana",
        extensions: ["efif"]
      },
      "application/vnd.pmi.widget": {
        source: "iana",
        extensions: ["wg"]
      },
      "application/vnd.poc.group-advertisement+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.pocketlearn": {
        source: "iana",
        extensions: ["plf"]
      },
      "application/vnd.powerbuilder6": {
        source: "iana",
        extensions: ["pbd"]
      },
      "application/vnd.powerbuilder6-s": {
        source: "iana"
      },
      "application/vnd.powerbuilder7": {
        source: "iana"
      },
      "application/vnd.powerbuilder7-s": {
        source: "iana"
      },
      "application/vnd.powerbuilder75": {
        source: "iana"
      },
      "application/vnd.powerbuilder75-s": {
        source: "iana"
      },
      "application/vnd.preminet": {
        source: "iana"
      },
      "application/vnd.previewsystems.box": {
        source: "iana",
        extensions: ["box"]
      },
      "application/vnd.proteus.magazine": {
        source: "iana",
        extensions: ["mgz"]
      },
      "application/vnd.psfs": {
        source: "iana"
      },
      "application/vnd.publishare-delta-tree": {
        source: "iana",
        extensions: ["qps"]
      },
      "application/vnd.pvi.ptid1": {
        source: "iana",
        extensions: ["ptid"]
      },
      "application/vnd.pwg-multiplexed": {
        source: "iana"
      },
      "application/vnd.pwg-xhtml-print+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.qualcomm.brew-app-res": {
        source: "iana"
      },
      "application/vnd.quarantainenet": {
        source: "iana"
      },
      "application/vnd.quark.quarkxpress": {
        source: "iana",
        extensions: ["qxd", "qxt", "qwd", "qwt", "qxl", "qxb"]
      },
      "application/vnd.quobject-quoxdocument": {
        source: "iana"
      },
      "application/vnd.radisys.moml+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-audit+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-audit-conf+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-audit-conn+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-audit-dialog+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-audit-stream+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-conf+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-dialog+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-dialog-base+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-dialog-fax-detect+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-dialog-fax-sendrecv+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-dialog-group+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-dialog-speech+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.radisys.msml-dialog-transform+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.rainstor.data": {
        source: "iana"
      },
      "application/vnd.rapid": {
        source: "iana"
      },
      "application/vnd.rar": {
        source: "iana",
        extensions: ["rar"]
      },
      "application/vnd.realvnc.bed": {
        source: "iana",
        extensions: ["bed"]
      },
      "application/vnd.recordare.musicxml": {
        source: "iana",
        extensions: ["mxl"]
      },
      "application/vnd.recordare.musicxml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["musicxml"]
      },
      "application/vnd.renlearn.rlprint": {
        source: "iana"
      },
      "application/vnd.resilient.logic": {
        source: "iana"
      },
      "application/vnd.restful+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.rig.cryptonote": {
        source: "iana",
        extensions: ["cryptonote"]
      },
      "application/vnd.rim.cod": {
        source: "apache",
        extensions: ["cod"]
      },
      "application/vnd.rn-realmedia": {
        source: "apache",
        extensions: ["rm"]
      },
      "application/vnd.rn-realmedia-vbr": {
        source: "apache",
        extensions: ["rmvb"]
      },
      "application/vnd.route66.link66+xml": {
        source: "iana",
        compressible: true,
        extensions: ["link66"]
      },
      "application/vnd.rs-274x": {
        source: "iana"
      },
      "application/vnd.ruckus.download": {
        source: "iana"
      },
      "application/vnd.s3sms": {
        source: "iana"
      },
      "application/vnd.sailingtracker.track": {
        source: "iana",
        extensions: ["st"]
      },
      "application/vnd.sar": {
        source: "iana"
      },
      "application/vnd.sbm.cid": {
        source: "iana"
      },
      "application/vnd.sbm.mid2": {
        source: "iana"
      },
      "application/vnd.scribus": {
        source: "iana"
      },
      "application/vnd.sealed.3df": {
        source: "iana"
      },
      "application/vnd.sealed.csf": {
        source: "iana"
      },
      "application/vnd.sealed.doc": {
        source: "iana"
      },
      "application/vnd.sealed.eml": {
        source: "iana"
      },
      "application/vnd.sealed.mht": {
        source: "iana"
      },
      "application/vnd.sealed.net": {
        source: "iana"
      },
      "application/vnd.sealed.ppt": {
        source: "iana"
      },
      "application/vnd.sealed.tiff": {
        source: "iana"
      },
      "application/vnd.sealed.xls": {
        source: "iana"
      },
      "application/vnd.sealedmedia.softseal.html": {
        source: "iana"
      },
      "application/vnd.sealedmedia.softseal.pdf": {
        source: "iana"
      },
      "application/vnd.seemail": {
        source: "iana",
        extensions: ["see"]
      },
      "application/vnd.seis+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.sema": {
        source: "iana",
        extensions: ["sema"]
      },
      "application/vnd.semd": {
        source: "iana",
        extensions: ["semd"]
      },
      "application/vnd.semf": {
        source: "iana",
        extensions: ["semf"]
      },
      "application/vnd.shade-save-file": {
        source: "iana"
      },
      "application/vnd.shana.informed.formdata": {
        source: "iana",
        extensions: ["ifm"]
      },
      "application/vnd.shana.informed.formtemplate": {
        source: "iana",
        extensions: ["itp"]
      },
      "application/vnd.shana.informed.interchange": {
        source: "iana",
        extensions: ["iif"]
      },
      "application/vnd.shana.informed.package": {
        source: "iana",
        extensions: ["ipk"]
      },
      "application/vnd.shootproof+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.shopkick+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.shp": {
        source: "iana"
      },
      "application/vnd.shx": {
        source: "iana"
      },
      "application/vnd.sigrok.session": {
        source: "iana"
      },
      "application/vnd.simtech-mindmapper": {
        source: "iana",
        extensions: ["twd", "twds"]
      },
      "application/vnd.siren+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.smaf": {
        source: "iana",
        extensions: ["mmf"]
      },
      "application/vnd.smart.notebook": {
        source: "iana"
      },
      "application/vnd.smart.teacher": {
        source: "iana",
        extensions: ["teacher"]
      },
      "application/vnd.snesdev-page-table": {
        source: "iana"
      },
      "application/vnd.software602.filler.form+xml": {
        source: "iana",
        compressible: true,
        extensions: ["fo"]
      },
      "application/vnd.software602.filler.form-xml-zip": {
        source: "iana"
      },
      "application/vnd.solent.sdkm+xml": {
        source: "iana",
        compressible: true,
        extensions: ["sdkm", "sdkd"]
      },
      "application/vnd.spotfire.dxp": {
        source: "iana",
        extensions: ["dxp"]
      },
      "application/vnd.spotfire.sfs": {
        source: "iana",
        extensions: ["sfs"]
      },
      "application/vnd.sqlite3": {
        source: "iana"
      },
      "application/vnd.sss-cod": {
        source: "iana"
      },
      "application/vnd.sss-dtf": {
        source: "iana"
      },
      "application/vnd.sss-ntf": {
        source: "iana"
      },
      "application/vnd.stardivision.calc": {
        source: "apache",
        extensions: ["sdc"]
      },
      "application/vnd.stardivision.draw": {
        source: "apache",
        extensions: ["sda"]
      },
      "application/vnd.stardivision.impress": {
        source: "apache",
        extensions: ["sdd"]
      },
      "application/vnd.stardivision.math": {
        source: "apache",
        extensions: ["smf"]
      },
      "application/vnd.stardivision.writer": {
        source: "apache",
        extensions: ["sdw", "vor"]
      },
      "application/vnd.stardivision.writer-global": {
        source: "apache",
        extensions: ["sgl"]
      },
      "application/vnd.stepmania.package": {
        source: "iana",
        extensions: ["smzip"]
      },
      "application/vnd.stepmania.stepchart": {
        source: "iana",
        extensions: ["sm"]
      },
      "application/vnd.street-stream": {
        source: "iana"
      },
      "application/vnd.sun.wadl+xml": {
        source: "iana",
        compressible: true,
        extensions: ["wadl"]
      },
      "application/vnd.sun.xml.calc": {
        source: "apache",
        extensions: ["sxc"]
      },
      "application/vnd.sun.xml.calc.template": {
        source: "apache",
        extensions: ["stc"]
      },
      "application/vnd.sun.xml.draw": {
        source: "apache",
        extensions: ["sxd"]
      },
      "application/vnd.sun.xml.draw.template": {
        source: "apache",
        extensions: ["std"]
      },
      "application/vnd.sun.xml.impress": {
        source: "apache",
        extensions: ["sxi"]
      },
      "application/vnd.sun.xml.impress.template": {
        source: "apache",
        extensions: ["sti"]
      },
      "application/vnd.sun.xml.math": {
        source: "apache",
        extensions: ["sxm"]
      },
      "application/vnd.sun.xml.writer": {
        source: "apache",
        extensions: ["sxw"]
      },
      "application/vnd.sun.xml.writer.global": {
        source: "apache",
        extensions: ["sxg"]
      },
      "application/vnd.sun.xml.writer.template": {
        source: "apache",
        extensions: ["stw"]
      },
      "application/vnd.sus-calendar": {
        source: "iana",
        extensions: ["sus", "susp"]
      },
      "application/vnd.svd": {
        source: "iana",
        extensions: ["svd"]
      },
      "application/vnd.swiftview-ics": {
        source: "iana"
      },
      "application/vnd.sycle+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.syft+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.symbian.install": {
        source: "apache",
        extensions: ["sis", "sisx"]
      },
      "application/vnd.syncml+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["xsm"]
      },
      "application/vnd.syncml.dm+wbxml": {
        source: "iana",
        charset: "UTF-8",
        extensions: ["bdm"]
      },
      "application/vnd.syncml.dm+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["xdm"]
      },
      "application/vnd.syncml.dm.notification": {
        source: "iana"
      },
      "application/vnd.syncml.dmddf+wbxml": {
        source: "iana"
      },
      "application/vnd.syncml.dmddf+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["ddf"]
      },
      "application/vnd.syncml.dmtnds+wbxml": {
        source: "iana"
      },
      "application/vnd.syncml.dmtnds+xml": {
        source: "iana",
        charset: "UTF-8",
        compressible: true
      },
      "application/vnd.syncml.ds.notification": {
        source: "iana"
      },
      "application/vnd.tableschema+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.tao.intent-module-archive": {
        source: "iana",
        extensions: ["tao"]
      },
      "application/vnd.tcpdump.pcap": {
        source: "iana",
        extensions: ["pcap", "cap", "dmp"]
      },
      "application/vnd.think-cell.ppttc+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.tmd.mediaflex.api+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.tml": {
        source: "iana"
      },
      "application/vnd.tmobile-livetv": {
        source: "iana",
        extensions: ["tmo"]
      },
      "application/vnd.tri.onesource": {
        source: "iana"
      },
      "application/vnd.trid.tpt": {
        source: "iana",
        extensions: ["tpt"]
      },
      "application/vnd.triscape.mxs": {
        source: "iana",
        extensions: ["mxs"]
      },
      "application/vnd.trueapp": {
        source: "iana",
        extensions: ["tra"]
      },
      "application/vnd.truedoc": {
        source: "iana"
      },
      "application/vnd.ubisoft.webplayer": {
        source: "iana"
      },
      "application/vnd.ufdl": {
        source: "iana",
        extensions: ["ufd", "ufdl"]
      },
      "application/vnd.uiq.theme": {
        source: "iana",
        extensions: ["utz"]
      },
      "application/vnd.umajin": {
        source: "iana",
        extensions: ["umj"]
      },
      "application/vnd.unity": {
        source: "iana",
        extensions: ["unityweb"]
      },
      "application/vnd.uoml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["uoml"]
      },
      "application/vnd.uplanet.alert": {
        source: "iana"
      },
      "application/vnd.uplanet.alert-wbxml": {
        source: "iana"
      },
      "application/vnd.uplanet.bearer-choice": {
        source: "iana"
      },
      "application/vnd.uplanet.bearer-choice-wbxml": {
        source: "iana"
      },
      "application/vnd.uplanet.cacheop": {
        source: "iana"
      },
      "application/vnd.uplanet.cacheop-wbxml": {
        source: "iana"
      },
      "application/vnd.uplanet.channel": {
        source: "iana"
      },
      "application/vnd.uplanet.channel-wbxml": {
        source: "iana"
      },
      "application/vnd.uplanet.list": {
        source: "iana"
      },
      "application/vnd.uplanet.list-wbxml": {
        source: "iana"
      },
      "application/vnd.uplanet.listcmd": {
        source: "iana"
      },
      "application/vnd.uplanet.listcmd-wbxml": {
        source: "iana"
      },
      "application/vnd.uplanet.signal": {
        source: "iana"
      },
      "application/vnd.uri-map": {
        source: "iana"
      },
      "application/vnd.valve.source.material": {
        source: "iana"
      },
      "application/vnd.vcx": {
        source: "iana",
        extensions: ["vcx"]
      },
      "application/vnd.vd-study": {
        source: "iana"
      },
      "application/vnd.vectorworks": {
        source: "iana"
      },
      "application/vnd.vel+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.verimatrix.vcas": {
        source: "iana"
      },
      "application/vnd.veritone.aion+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.veryant.thin": {
        source: "iana"
      },
      "application/vnd.ves.encrypted": {
        source: "iana"
      },
      "application/vnd.vidsoft.vidconference": {
        source: "iana"
      },
      "application/vnd.visio": {
        source: "iana",
        extensions: ["vsd", "vst", "vss", "vsw"]
      },
      "application/vnd.visionary": {
        source: "iana",
        extensions: ["vis"]
      },
      "application/vnd.vividence.scriptfile": {
        source: "iana"
      },
      "application/vnd.vsf": {
        source: "iana",
        extensions: ["vsf"]
      },
      "application/vnd.wap.sic": {
        source: "iana"
      },
      "application/vnd.wap.slc": {
        source: "iana"
      },
      "application/vnd.wap.wbxml": {
        source: "iana",
        charset: "UTF-8",
        extensions: ["wbxml"]
      },
      "application/vnd.wap.wmlc": {
        source: "iana",
        extensions: ["wmlc"]
      },
      "application/vnd.wap.wmlscriptc": {
        source: "iana",
        extensions: ["wmlsc"]
      },
      "application/vnd.webturbo": {
        source: "iana",
        extensions: ["wtb"]
      },
      "application/vnd.wfa.dpp": {
        source: "iana"
      },
      "application/vnd.wfa.p2p": {
        source: "iana"
      },
      "application/vnd.wfa.wsc": {
        source: "iana"
      },
      "application/vnd.windows.devicepairing": {
        source: "iana"
      },
      "application/vnd.wmc": {
        source: "iana"
      },
      "application/vnd.wmf.bootstrap": {
        source: "iana"
      },
      "application/vnd.wolfram.mathematica": {
        source: "iana"
      },
      "application/vnd.wolfram.mathematica.package": {
        source: "iana"
      },
      "application/vnd.wolfram.player": {
        source: "iana",
        extensions: ["nbp"]
      },
      "application/vnd.wordperfect": {
        source: "iana",
        extensions: ["wpd"]
      },
      "application/vnd.wqd": {
        source: "iana",
        extensions: ["wqd"]
      },
      "application/vnd.wrq-hp3000-labelled": {
        source: "iana"
      },
      "application/vnd.wt.stf": {
        source: "iana",
        extensions: ["stf"]
      },
      "application/vnd.wv.csp+wbxml": {
        source: "iana"
      },
      "application/vnd.wv.csp+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.wv.ssp+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.xacml+json": {
        source: "iana",
        compressible: true
      },
      "application/vnd.xara": {
        source: "iana",
        extensions: ["xar"]
      },
      "application/vnd.xfdl": {
        source: "iana",
        extensions: ["xfdl"]
      },
      "application/vnd.xfdl.webform": {
        source: "iana"
      },
      "application/vnd.xmi+xml": {
        source: "iana",
        compressible: true
      },
      "application/vnd.xmpie.cpkg": {
        source: "iana"
      },
      "application/vnd.xmpie.dpkg": {
        source: "iana"
      },
      "application/vnd.xmpie.plan": {
        source: "iana"
      },
      "application/vnd.xmpie.ppkg": {
        source: "iana"
      },
      "application/vnd.xmpie.xlim": {
        source: "iana"
      },
      "application/vnd.yamaha.hv-dic": {
        source: "iana",
        extensions: ["hvd"]
      },
      "application/vnd.yamaha.hv-script": {
        source: "iana",
        extensions: ["hvs"]
      },
      "application/vnd.yamaha.hv-voice": {
        source: "iana",
        extensions: ["hvp"]
      },
      "application/vnd.yamaha.openscoreformat": {
        source: "iana",
        extensions: ["osf"]
      },
      "application/vnd.yamaha.openscoreformat.osfpvg+xml": {
        source: "iana",
        compressible: true,
        extensions: ["osfpvg"]
      },
      "application/vnd.yamaha.remote-setup": {
        source: "iana"
      },
      "application/vnd.yamaha.smaf-audio": {
        source: "iana",
        extensions: ["saf"]
      },
      "application/vnd.yamaha.smaf-phrase": {
        source: "iana",
        extensions: ["spf"]
      },
      "application/vnd.yamaha.through-ngn": {
        source: "iana"
      },
      "application/vnd.yamaha.tunnel-udpencap": {
        source: "iana"
      },
      "application/vnd.yaoweme": {
        source: "iana"
      },
      "application/vnd.yellowriver-custom-menu": {
        source: "iana",
        extensions: ["cmp"]
      },
      "application/vnd.youtube.yt": {
        source: "iana"
      },
      "application/vnd.zul": {
        source: "iana",
        extensions: ["zir", "zirz"]
      },
      "application/vnd.zzazz.deck+xml": {
        source: "iana",
        compressible: true,
        extensions: ["zaz"]
      },
      "application/voicexml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["vxml"]
      },
      "application/voucher-cms+json": {
        source: "iana",
        compressible: true
      },
      "application/vq-rtcpxr": {
        source: "iana"
      },
      "application/wasm": {
        source: "iana",
        compressible: true,
        extensions: ["wasm"]
      },
      "application/watcherinfo+xml": {
        source: "iana",
        compressible: true,
        extensions: ["wif"]
      },
      "application/webpush-options+json": {
        source: "iana",
        compressible: true
      },
      "application/whoispp-query": {
        source: "iana"
      },
      "application/whoispp-response": {
        source: "iana"
      },
      "application/widget": {
        source: "iana",
        extensions: ["wgt"]
      },
      "application/winhlp": {
        source: "apache",
        extensions: ["hlp"]
      },
      "application/wita": {
        source: "iana"
      },
      "application/wordperfect5.1": {
        source: "iana"
      },
      "application/wsdl+xml": {
        source: "iana",
        compressible: true,
        extensions: ["wsdl"]
      },
      "application/wspolicy+xml": {
        source: "iana",
        compressible: true,
        extensions: ["wspolicy"]
      },
      "application/x-7z-compressed": {
        source: "apache",
        compressible: false,
        extensions: ["7z"]
      },
      "application/x-abiword": {
        source: "apache",
        extensions: ["abw"]
      },
      "application/x-ace-compressed": {
        source: "apache",
        extensions: ["ace"]
      },
      "application/x-amf": {
        source: "apache"
      },
      "application/x-apple-diskimage": {
        source: "apache",
        extensions: ["dmg"]
      },
      "application/x-arj": {
        compressible: false,
        extensions: ["arj"]
      },
      "application/x-authorware-bin": {
        source: "apache",
        extensions: ["aab", "x32", "u32", "vox"]
      },
      "application/x-authorware-map": {
        source: "apache",
        extensions: ["aam"]
      },
      "application/x-authorware-seg": {
        source: "apache",
        extensions: ["aas"]
      },
      "application/x-bcpio": {
        source: "apache",
        extensions: ["bcpio"]
      },
      "application/x-bdoc": {
        compressible: false,
        extensions: ["bdoc"]
      },
      "application/x-bittorrent": {
        source: "apache",
        extensions: ["torrent"]
      },
      "application/x-blorb": {
        source: "apache",
        extensions: ["blb", "blorb"]
      },
      "application/x-bzip": {
        source: "apache",
        compressible: false,
        extensions: ["bz"]
      },
      "application/x-bzip2": {
        source: "apache",
        compressible: false,
        extensions: ["bz2", "boz"]
      },
      "application/x-cbr": {
        source: "apache",
        extensions: ["cbr", "cba", "cbt", "cbz", "cb7"]
      },
      "application/x-cdlink": {
        source: "apache",
        extensions: ["vcd"]
      },
      "application/x-cfs-compressed": {
        source: "apache",
        extensions: ["cfs"]
      },
      "application/x-chat": {
        source: "apache",
        extensions: ["chat"]
      },
      "application/x-chess-pgn": {
        source: "apache",
        extensions: ["pgn"]
      },
      "application/x-chrome-extension": {
        extensions: ["crx"]
      },
      "application/x-cocoa": {
        source: "nginx",
        extensions: ["cco"]
      },
      "application/x-compress": {
        source: "apache"
      },
      "application/x-conference": {
        source: "apache",
        extensions: ["nsc"]
      },
      "application/x-cpio": {
        source: "apache",
        extensions: ["cpio"]
      },
      "application/x-csh": {
        source: "apache",
        extensions: ["csh"]
      },
      "application/x-deb": {
        compressible: false
      },
      "application/x-debian-package": {
        source: "apache",
        extensions: ["deb", "udeb"]
      },
      "application/x-dgc-compressed": {
        source: "apache",
        extensions: ["dgc"]
      },
      "application/x-director": {
        source: "apache",
        extensions: ["dir", "dcr", "dxr", "cst", "cct", "cxt", "w3d", "fgd", "swa"]
      },
      "application/x-doom": {
        source: "apache",
        extensions: ["wad"]
      },
      "application/x-dtbncx+xml": {
        source: "apache",
        compressible: true,
        extensions: ["ncx"]
      },
      "application/x-dtbook+xml": {
        source: "apache",
        compressible: true,
        extensions: ["dtb"]
      },
      "application/x-dtbresource+xml": {
        source: "apache",
        compressible: true,
        extensions: ["res"]
      },
      "application/x-dvi": {
        source: "apache",
        compressible: false,
        extensions: ["dvi"]
      },
      "application/x-envoy": {
        source: "apache",
        extensions: ["evy"]
      },
      "application/x-eva": {
        source: "apache",
        extensions: ["eva"]
      },
      "application/x-font-bdf": {
        source: "apache",
        extensions: ["bdf"]
      },
      "application/x-font-dos": {
        source: "apache"
      },
      "application/x-font-framemaker": {
        source: "apache"
      },
      "application/x-font-ghostscript": {
        source: "apache",
        extensions: ["gsf"]
      },
      "application/x-font-libgrx": {
        source: "apache"
      },
      "application/x-font-linux-psf": {
        source: "apache",
        extensions: ["psf"]
      },
      "application/x-font-pcf": {
        source: "apache",
        extensions: ["pcf"]
      },
      "application/x-font-snf": {
        source: "apache",
        extensions: ["snf"]
      },
      "application/x-font-speedo": {
        source: "apache"
      },
      "application/x-font-sunos-news": {
        source: "apache"
      },
      "application/x-font-type1": {
        source: "apache",
        extensions: ["pfa", "pfb", "pfm", "afm"]
      },
      "application/x-font-vfont": {
        source: "apache"
      },
      "application/x-freearc": {
        source: "apache",
        extensions: ["arc"]
      },
      "application/x-futuresplash": {
        source: "apache",
        extensions: ["spl"]
      },
      "application/x-gca-compressed": {
        source: "apache",
        extensions: ["gca"]
      },
      "application/x-glulx": {
        source: "apache",
        extensions: ["ulx"]
      },
      "application/x-gnumeric": {
        source: "apache",
        extensions: ["gnumeric"]
      },
      "application/x-gramps-xml": {
        source: "apache",
        extensions: ["gramps"]
      },
      "application/x-gtar": {
        source: "apache",
        extensions: ["gtar"]
      },
      "application/x-gzip": {
        source: "apache"
      },
      "application/x-hdf": {
        source: "apache",
        extensions: ["hdf"]
      },
      "application/x-httpd-php": {
        compressible: true,
        extensions: ["php"]
      },
      "application/x-install-instructions": {
        source: "apache",
        extensions: ["install"]
      },
      "application/x-iso9660-image": {
        source: "apache",
        extensions: ["iso"]
      },
      "application/x-iwork-keynote-sffkey": {
        extensions: ["key"]
      },
      "application/x-iwork-numbers-sffnumbers": {
        extensions: ["numbers"]
      },
      "application/x-iwork-pages-sffpages": {
        extensions: ["pages"]
      },
      "application/x-java-archive-diff": {
        source: "nginx",
        extensions: ["jardiff"]
      },
      "application/x-java-jnlp-file": {
        source: "apache",
        compressible: false,
        extensions: ["jnlp"]
      },
      "application/x-javascript": {
        compressible: true
      },
      "application/x-keepass2": {
        extensions: ["kdbx"]
      },
      "application/x-latex": {
        source: "apache",
        compressible: false,
        extensions: ["latex"]
      },
      "application/x-lua-bytecode": {
        extensions: ["luac"]
      },
      "application/x-lzh-compressed": {
        source: "apache",
        extensions: ["lzh", "lha"]
      },
      "application/x-makeself": {
        source: "nginx",
        extensions: ["run"]
      },
      "application/x-mie": {
        source: "apache",
        extensions: ["mie"]
      },
      "application/x-mobipocket-ebook": {
        source: "apache",
        extensions: ["prc", "mobi"]
      },
      "application/x-mpegurl": {
        compressible: false
      },
      "application/x-ms-application": {
        source: "apache",
        extensions: ["application"]
      },
      "application/x-ms-shortcut": {
        source: "apache",
        extensions: ["lnk"]
      },
      "application/x-ms-wmd": {
        source: "apache",
        extensions: ["wmd"]
      },
      "application/x-ms-wmz": {
        source: "apache",
        extensions: ["wmz"]
      },
      "application/x-ms-xbap": {
        source: "apache",
        extensions: ["xbap"]
      },
      "application/x-msaccess": {
        source: "apache",
        extensions: ["mdb"]
      },
      "application/x-msbinder": {
        source: "apache",
        extensions: ["obd"]
      },
      "application/x-mscardfile": {
        source: "apache",
        extensions: ["crd"]
      },
      "application/x-msclip": {
        source: "apache",
        extensions: ["clp"]
      },
      "application/x-msdos-program": {
        extensions: ["exe"]
      },
      "application/x-msdownload": {
        source: "apache",
        extensions: ["exe", "dll", "com", "bat", "msi"]
      },
      "application/x-msmediaview": {
        source: "apache",
        extensions: ["mvb", "m13", "m14"]
      },
      "application/x-msmetafile": {
        source: "apache",
        extensions: ["wmf", "wmz", "emf", "emz"]
      },
      "application/x-msmoney": {
        source: "apache",
        extensions: ["mny"]
      },
      "application/x-mspublisher": {
        source: "apache",
        extensions: ["pub"]
      },
      "application/x-msschedule": {
        source: "apache",
        extensions: ["scd"]
      },
      "application/x-msterminal": {
        source: "apache",
        extensions: ["trm"]
      },
      "application/x-mswrite": {
        source: "apache",
        extensions: ["wri"]
      },
      "application/x-netcdf": {
        source: "apache",
        extensions: ["nc", "cdf"]
      },
      "application/x-ns-proxy-autoconfig": {
        compressible: true,
        extensions: ["pac"]
      },
      "application/x-nzb": {
        source: "apache",
        extensions: ["nzb"]
      },
      "application/x-perl": {
        source: "nginx",
        extensions: ["pl", "pm"]
      },
      "application/x-pilot": {
        source: "nginx",
        extensions: ["prc", "pdb"]
      },
      "application/x-pkcs12": {
        source: "apache",
        compressible: false,
        extensions: ["p12", "pfx"]
      },
      "application/x-pkcs7-certificates": {
        source: "apache",
        extensions: ["p7b", "spc"]
      },
      "application/x-pkcs7-certreqresp": {
        source: "apache",
        extensions: ["p7r"]
      },
      "application/x-pki-message": {
        source: "iana"
      },
      "application/x-rar-compressed": {
        source: "apache",
        compressible: false,
        extensions: ["rar"]
      },
      "application/x-redhat-package-manager": {
        source: "nginx",
        extensions: ["rpm"]
      },
      "application/x-research-info-systems": {
        source: "apache",
        extensions: ["ris"]
      },
      "application/x-sea": {
        source: "nginx",
        extensions: ["sea"]
      },
      "application/x-sh": {
        source: "apache",
        compressible: true,
        extensions: ["sh"]
      },
      "application/x-shar": {
        source: "apache",
        extensions: ["shar"]
      },
      "application/x-shockwave-flash": {
        source: "apache",
        compressible: false,
        extensions: ["swf"]
      },
      "application/x-silverlight-app": {
        source: "apache",
        extensions: ["xap"]
      },
      "application/x-sql": {
        source: "apache",
        extensions: ["sql"]
      },
      "application/x-stuffit": {
        source: "apache",
        compressible: false,
        extensions: ["sit"]
      },
      "application/x-stuffitx": {
        source: "apache",
        extensions: ["sitx"]
      },
      "application/x-subrip": {
        source: "apache",
        extensions: ["srt"]
      },
      "application/x-sv4cpio": {
        source: "apache",
        extensions: ["sv4cpio"]
      },
      "application/x-sv4crc": {
        source: "apache",
        extensions: ["sv4crc"]
      },
      "application/x-t3vm-image": {
        source: "apache",
        extensions: ["t3"]
      },
      "application/x-tads": {
        source: "apache",
        extensions: ["gam"]
      },
      "application/x-tar": {
        source: "apache",
        compressible: true,
        extensions: ["tar"]
      },
      "application/x-tcl": {
        source: "apache",
        extensions: ["tcl", "tk"]
      },
      "application/x-tex": {
        source: "apache",
        extensions: ["tex"]
      },
      "application/x-tex-tfm": {
        source: "apache",
        extensions: ["tfm"]
      },
      "application/x-texinfo": {
        source: "apache",
        extensions: ["texinfo", "texi"]
      },
      "application/x-tgif": {
        source: "apache",
        extensions: ["obj"]
      },
      "application/x-ustar": {
        source: "apache",
        extensions: ["ustar"]
      },
      "application/x-virtualbox-hdd": {
        compressible: true,
        extensions: ["hdd"]
      },
      "application/x-virtualbox-ova": {
        compressible: true,
        extensions: ["ova"]
      },
      "application/x-virtualbox-ovf": {
        compressible: true,
        extensions: ["ovf"]
      },
      "application/x-virtualbox-vbox": {
        compressible: true,
        extensions: ["vbox"]
      },
      "application/x-virtualbox-vbox-extpack": {
        compressible: false,
        extensions: ["vbox-extpack"]
      },
      "application/x-virtualbox-vdi": {
        compressible: true,
        extensions: ["vdi"]
      },
      "application/x-virtualbox-vhd": {
        compressible: true,
        extensions: ["vhd"]
      },
      "application/x-virtualbox-vmdk": {
        compressible: true,
        extensions: ["vmdk"]
      },
      "application/x-wais-source": {
        source: "apache",
        extensions: ["src"]
      },
      "application/x-web-app-manifest+json": {
        compressible: true,
        extensions: ["webapp"]
      },
      "application/x-www-form-urlencoded": {
        source: "iana",
        compressible: true
      },
      "application/x-x509-ca-cert": {
        source: "iana",
        extensions: ["der", "crt", "pem"]
      },
      "application/x-x509-ca-ra-cert": {
        source: "iana"
      },
      "application/x-x509-next-ca-cert": {
        source: "iana"
      },
      "application/x-xfig": {
        source: "apache",
        extensions: ["fig"]
      },
      "application/x-xliff+xml": {
        source: "apache",
        compressible: true,
        extensions: ["xlf"]
      },
      "application/x-xpinstall": {
        source: "apache",
        compressible: false,
        extensions: ["xpi"]
      },
      "application/x-xz": {
        source: "apache",
        extensions: ["xz"]
      },
      "application/x-zmachine": {
        source: "apache",
        extensions: ["z1", "z2", "z3", "z4", "z5", "z6", "z7", "z8"]
      },
      "application/x400-bp": {
        source: "iana"
      },
      "application/xacml+xml": {
        source: "iana",
        compressible: true
      },
      "application/xaml+xml": {
        source: "apache",
        compressible: true,
        extensions: ["xaml"]
      },
      "application/xcap-att+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xav"]
      },
      "application/xcap-caps+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xca"]
      },
      "application/xcap-diff+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xdf"]
      },
      "application/xcap-el+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xel"]
      },
      "application/xcap-error+xml": {
        source: "iana",
        compressible: true
      },
      "application/xcap-ns+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xns"]
      },
      "application/xcon-conference-info+xml": {
        source: "iana",
        compressible: true
      },
      "application/xcon-conference-info-diff+xml": {
        source: "iana",
        compressible: true
      },
      "application/xenc+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xenc"]
      },
      "application/xhtml+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xhtml", "xht"]
      },
      "application/xhtml-voice+xml": {
        source: "apache",
        compressible: true
      },
      "application/xliff+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xlf"]
      },
      "application/xml": {
        source: "iana",
        compressible: true,
        extensions: ["xml", "xsl", "xsd", "rng"]
      },
      "application/xml-dtd": {
        source: "iana",
        compressible: true,
        extensions: ["dtd"]
      },
      "application/xml-external-parsed-entity": {
        source: "iana"
      },
      "application/xml-patch+xml": {
        source: "iana",
        compressible: true
      },
      "application/xmpp+xml": {
        source: "iana",
        compressible: true
      },
      "application/xop+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xop"]
      },
      "application/xproc+xml": {
        source: "apache",
        compressible: true,
        extensions: ["xpl"]
      },
      "application/xslt+xml": {
        source: "iana",
        compressible: true,
        extensions: ["xsl", "xslt"]
      },
      "application/xspf+xml": {
        source: "apache",
        compressible: true,
        extensions: ["xspf"]
      },
      "application/xv+xml": {
        source: "iana",
        compressible: true,
        extensions: ["mxml", "xhvml", "xvml", "xvm"]
      },
      "application/yang": {
        source: "iana",
        extensions: ["yang"]
      },
      "application/yang-data+json": {
        source: "iana",
        compressible: true
      },
      "application/yang-data+xml": {
        source: "iana",
        compressible: true
      },
      "application/yang-patch+json": {
        source: "iana",
        compressible: true
      },
      "application/yang-patch+xml": {
        source: "iana",
        compressible: true
      },
      "application/yin+xml": {
        source: "iana",
        compressible: true,
        extensions: ["yin"]
      },
      "application/zip": {
        source: "iana",
        compressible: false,
        extensions: ["zip"]
      },
      "application/zlib": {
        source: "iana"
      },
      "application/zstd": {
        source: "iana"
      },
      "audio/1d-interleaved-parityfec": {
        source: "iana"
      },
      "audio/32kadpcm": {
        source: "iana"
      },
      "audio/3gpp": {
        source: "iana",
        compressible: false,
        extensions: ["3gpp"]
      },
      "audio/3gpp2": {
        source: "iana"
      },
      "audio/aac": {
        source: "iana"
      },
      "audio/ac3": {
        source: "iana"
      },
      "audio/adpcm": {
        source: "apache",
        extensions: ["adp"]
      },
      "audio/amr": {
        source: "iana",
        extensions: ["amr"]
      },
      "audio/amr-wb": {
        source: "iana"
      },
      "audio/amr-wb+": {
        source: "iana"
      },
      "audio/aptx": {
        source: "iana"
      },
      "audio/asc": {
        source: "iana"
      },
      "audio/atrac-advanced-lossless": {
        source: "iana"
      },
      "audio/atrac-x": {
        source: "iana"
      },
      "audio/atrac3": {
        source: "iana"
      },
      "audio/basic": {
        source: "iana",
        compressible: false,
        extensions: ["au", "snd"]
      },
      "audio/bv16": {
        source: "iana"
      },
      "audio/bv32": {
        source: "iana"
      },
      "audio/clearmode": {
        source: "iana"
      },
      "audio/cn": {
        source: "iana"
      },
      "audio/dat12": {
        source: "iana"
      },
      "audio/dls": {
        source: "iana"
      },
      "audio/dsr-es201108": {
        source: "iana"
      },
      "audio/dsr-es202050": {
        source: "iana"
      },
      "audio/dsr-es202211": {
        source: "iana"
      },
      "audio/dsr-es202212": {
        source: "iana"
      },
      "audio/dv": {
        source: "iana"
      },
      "audio/dvi4": {
        source: "iana"
      },
      "audio/eac3": {
        source: "iana"
      },
      "audio/encaprtp": {
        source: "iana"
      },
      "audio/evrc": {
        source: "iana"
      },
      "audio/evrc-qcp": {
        source: "iana"
      },
      "audio/evrc0": {
        source: "iana"
      },
      "audio/evrc1": {
        source: "iana"
      },
      "audio/evrcb": {
        source: "iana"
      },
      "audio/evrcb0": {
        source: "iana"
      },
      "audio/evrcb1": {
        source: "iana"
      },
      "audio/evrcnw": {
        source: "iana"
      },
      "audio/evrcnw0": {
        source: "iana"
      },
      "audio/evrcnw1": {
        source: "iana"
      },
      "audio/evrcwb": {
        source: "iana"
      },
      "audio/evrcwb0": {
        source: "iana"
      },
      "audio/evrcwb1": {
        source: "iana"
      },
      "audio/evs": {
        source: "iana"
      },
      "audio/flexfec": {
        source: "iana"
      },
      "audio/fwdred": {
        source: "iana"
      },
      "audio/g711-0": {
        source: "iana"
      },
      "audio/g719": {
        source: "iana"
      },
      "audio/g722": {
        source: "iana"
      },
      "audio/g7221": {
        source: "iana"
      },
      "audio/g723": {
        source: "iana"
      },
      "audio/g726-16": {
        source: "iana"
      },
      "audio/g726-24": {
        source: "iana"
      },
      "audio/g726-32": {
        source: "iana"
      },
      "audio/g726-40": {
        source: "iana"
      },
      "audio/g728": {
        source: "iana"
      },
      "audio/g729": {
        source: "iana"
      },
      "audio/g7291": {
        source: "iana"
      },
      "audio/g729d": {
        source: "iana"
      },
      "audio/g729e": {
        source: "iana"
      },
      "audio/gsm": {
        source: "iana"
      },
      "audio/gsm-efr": {
        source: "iana"
      },
      "audio/gsm-hr-08": {
        source: "iana"
      },
      "audio/ilbc": {
        source: "iana"
      },
      "audio/ip-mr_v2.5": {
        source: "iana"
      },
      "audio/isac": {
        source: "apache"
      },
      "audio/l16": {
        source: "iana"
      },
      "audio/l20": {
        source: "iana"
      },
      "audio/l24": {
        source: "iana",
        compressible: false
      },
      "audio/l8": {
        source: "iana"
      },
      "audio/lpc": {
        source: "iana"
      },
      "audio/melp": {
        source: "iana"
      },
      "audio/melp1200": {
        source: "iana"
      },
      "audio/melp2400": {
        source: "iana"
      },
      "audio/melp600": {
        source: "iana"
      },
      "audio/mhas": {
        source: "iana"
      },
      "audio/midi": {
        source: "apache",
        extensions: ["mid", "midi", "kar", "rmi"]
      },
      "audio/mobile-xmf": {
        source: "iana",
        extensions: ["mxmf"]
      },
      "audio/mp3": {
        compressible: false,
        extensions: ["mp3"]
      },
      "audio/mp4": {
        source: "iana",
        compressible: false,
        extensions: ["m4a", "mp4a"]
      },
      "audio/mp4a-latm": {
        source: "iana"
      },
      "audio/mpa": {
        source: "iana"
      },
      "audio/mpa-robust": {
        source: "iana"
      },
      "audio/mpeg": {
        source: "iana",
        compressible: false,
        extensions: ["mpga", "mp2", "mp2a", "mp3", "m2a", "m3a"]
      },
      "audio/mpeg4-generic": {
        source: "iana"
      },
      "audio/musepack": {
        source: "apache"
      },
      "audio/ogg": {
        source: "iana",
        compressible: false,
        extensions: ["oga", "ogg", "spx", "opus"]
      },
      "audio/opus": {
        source: "iana"
      },
      "audio/parityfec": {
        source: "iana"
      },
      "audio/pcma": {
        source: "iana"
      },
      "audio/pcma-wb": {
        source: "iana"
      },
      "audio/pcmu": {
        source: "iana"
      },
      "audio/pcmu-wb": {
        source: "iana"
      },
      "audio/prs.sid": {
        source: "iana"
      },
      "audio/qcelp": {
        source: "iana"
      },
      "audio/raptorfec": {
        source: "iana"
      },
      "audio/red": {
        source: "iana"
      },
      "audio/rtp-enc-aescm128": {
        source: "iana"
      },
      "audio/rtp-midi": {
        source: "iana"
      },
      "audio/rtploopback": {
        source: "iana"
      },
      "audio/rtx": {
        source: "iana"
      },
      "audio/s3m": {
        source: "apache",
        extensions: ["s3m"]
      },
      "audio/scip": {
        source: "iana"
      },
      "audio/silk": {
        source: "apache",
        extensions: ["sil"]
      },
      "audio/smv": {
        source: "iana"
      },
      "audio/smv-qcp": {
        source: "iana"
      },
      "audio/smv0": {
        source: "iana"
      },
      "audio/sofa": {
        source: "iana"
      },
      "audio/sp-midi": {
        source: "iana"
      },
      "audio/speex": {
        source: "iana"
      },
      "audio/t140c": {
        source: "iana"
      },
      "audio/t38": {
        source: "iana"
      },
      "audio/telephone-event": {
        source: "iana"
      },
      "audio/tetra_acelp": {
        source: "iana"
      },
      "audio/tetra_acelp_bb": {
        source: "iana"
      },
      "audio/tone": {
        source: "iana"
      },
      "audio/tsvcis": {
        source: "iana"
      },
      "audio/uemclip": {
        source: "iana"
      },
      "audio/ulpfec": {
        source: "iana"
      },
      "audio/usac": {
        source: "iana"
      },
      "audio/vdvi": {
        source: "iana"
      },
      "audio/vmr-wb": {
        source: "iana"
      },
      "audio/vnd.3gpp.iufp": {
        source: "iana"
      },
      "audio/vnd.4sb": {
        source: "iana"
      },
      "audio/vnd.audiokoz": {
        source: "iana"
      },
      "audio/vnd.celp": {
        source: "iana"
      },
      "audio/vnd.cisco.nse": {
        source: "iana"
      },
      "audio/vnd.cmles.radio-events": {
        source: "iana"
      },
      "audio/vnd.cns.anp1": {
        source: "iana"
      },
      "audio/vnd.cns.inf1": {
        source: "iana"
      },
      "audio/vnd.dece.audio": {
        source: "iana",
        extensions: ["uva", "uvva"]
      },
      "audio/vnd.digital-winds": {
        source: "iana",
        extensions: ["eol"]
      },
      "audio/vnd.dlna.adts": {
        source: "iana"
      },
      "audio/vnd.dolby.heaac.1": {
        source: "iana"
      },
      "audio/vnd.dolby.heaac.2": {
        source: "iana"
      },
      "audio/vnd.dolby.mlp": {
        source: "iana"
      },
      "audio/vnd.dolby.mps": {
        source: "iana"
      },
      "audio/vnd.dolby.pl2": {
        source: "iana"
      },
      "audio/vnd.dolby.pl2x": {
        source: "iana"
      },
      "audio/vnd.dolby.pl2z": {
        source: "iana"
      },
      "audio/vnd.dolby.pulse.1": {
        source: "iana"
      },
      "audio/vnd.dra": {
        source: "iana",
        extensions: ["dra"]
      },
      "audio/vnd.dts": {
        source: "iana",
        extensions: ["dts"]
      },
      "audio/vnd.dts.hd": {
        source: "iana",
        extensions: ["dtshd"]
      },
      "audio/vnd.dts.uhd": {
        source: "iana"
      },
      "audio/vnd.dvb.file": {
        source: "iana"
      },
      "audio/vnd.everad.plj": {
        source: "iana"
      },
      "audio/vnd.hns.audio": {
        source: "iana"
      },
      "audio/vnd.lucent.voice": {
        source: "iana",
        extensions: ["lvp"]
      },
      "audio/vnd.ms-playready.media.pya": {
        source: "iana",
        extensions: ["pya"]
      },
      "audio/vnd.nokia.mobile-xmf": {
        source: "iana"
      },
      "audio/vnd.nortel.vbk": {
        source: "iana"
      },
      "audio/vnd.nuera.ecelp4800": {
        source: "iana",
        extensions: ["ecelp4800"]
      },
      "audio/vnd.nuera.ecelp7470": {
        source: "iana",
        extensions: ["ecelp7470"]
      },
      "audio/vnd.nuera.ecelp9600": {
        source: "iana",
        extensions: ["ecelp9600"]
      },
      "audio/vnd.octel.sbc": {
        source: "iana"
      },
      "audio/vnd.presonus.multitrack": {
        source: "iana"
      },
      "audio/vnd.qcelp": {
        source: "iana"
      },
      "audio/vnd.rhetorex.32kadpcm": {
        source: "iana"
      },
      "audio/vnd.rip": {
        source: "iana",
        extensions: ["rip"]
      },
      "audio/vnd.rn-realaudio": {
        compressible: false
      },
      "audio/vnd.sealedmedia.softseal.mpeg": {
        source: "iana"
      },
      "audio/vnd.vmx.cvsd": {
        source: "iana"
      },
      "audio/vnd.wave": {
        compressible: false
      },
      "audio/vorbis": {
        source: "iana",
        compressible: false
      },
      "audio/vorbis-config": {
        source: "iana"
      },
      "audio/wav": {
        compressible: false,
        extensions: ["wav"]
      },
      "audio/wave": {
        compressible: false,
        extensions: ["wav"]
      },
      "audio/webm": {
        source: "apache",
        compressible: false,
        extensions: ["weba"]
      },
      "audio/x-aac": {
        source: "apache",
        compressible: false,
        extensions: ["aac"]
      },
      "audio/x-aiff": {
        source: "apache",
        extensions: ["aif", "aiff", "aifc"]
      },
      "audio/x-caf": {
        source: "apache",
        compressible: false,
        extensions: ["caf"]
      },
      "audio/x-flac": {
        source: "apache",
        extensions: ["flac"]
      },
      "audio/x-m4a": {
        source: "nginx",
        extensions: ["m4a"]
      },
      "audio/x-matroska": {
        source: "apache",
        extensions: ["mka"]
      },
      "audio/x-mpegurl": {
        source: "apache",
        extensions: ["m3u"]
      },
      "audio/x-ms-wax": {
        source: "apache",
        extensions: ["wax"]
      },
      "audio/x-ms-wma": {
        source: "apache",
        extensions: ["wma"]
      },
      "audio/x-pn-realaudio": {
        source: "apache",
        extensions: ["ram", "ra"]
      },
      "audio/x-pn-realaudio-plugin": {
        source: "apache",
        extensions: ["rmp"]
      },
      "audio/x-realaudio": {
        source: "nginx",
        extensions: ["ra"]
      },
      "audio/x-tta": {
        source: "apache"
      },
      "audio/x-wav": {
        source: "apache",
        extensions: ["wav"]
      },
      "audio/xm": {
        source: "apache",
        extensions: ["xm"]
      },
      "chemical/x-cdx": {
        source: "apache",
        extensions: ["cdx"]
      },
      "chemical/x-cif": {
        source: "apache",
        extensions: ["cif"]
      },
      "chemical/x-cmdf": {
        source: "apache",
        extensions: ["cmdf"]
      },
      "chemical/x-cml": {
        source: "apache",
        extensions: ["cml"]
      },
      "chemical/x-csml": {
        source: "apache",
        extensions: ["csml"]
      },
      "chemical/x-pdb": {
        source: "apache"
      },
      "chemical/x-xyz": {
        source: "apache",
        extensions: ["xyz"]
      },
      "font/collection": {
        source: "iana",
        extensions: ["ttc"]
      },
      "font/otf": {
        source: "iana",
        compressible: true,
        extensions: ["otf"]
      },
      "font/sfnt": {
        source: "iana"
      },
      "font/ttf": {
        source: "iana",
        compressible: true,
        extensions: ["ttf"]
      },
      "font/woff": {
        source: "iana",
        extensions: ["woff"]
      },
      "font/woff2": {
        source: "iana",
        extensions: ["woff2"]
      },
      "image/aces": {
        source: "iana",
        extensions: ["exr"]
      },
      "image/apng": {
        compressible: false,
        extensions: ["apng"]
      },
      "image/avci": {
        source: "iana",
        extensions: ["avci"]
      },
      "image/avcs": {
        source: "iana",
        extensions: ["avcs"]
      },
      "image/avif": {
        source: "iana",
        compressible: false,
        extensions: ["avif"]
      },
      "image/bmp": {
        source: "iana",
        compressible: true,
        extensions: ["bmp"]
      },
      "image/cgm": {
        source: "iana",
        extensions: ["cgm"]
      },
      "image/dicom-rle": {
        source: "iana",
        extensions: ["drle"]
      },
      "image/emf": {
        source: "iana",
        extensions: ["emf"]
      },
      "image/fits": {
        source: "iana",
        extensions: ["fits"]
      },
      "image/g3fax": {
        source: "iana",
        extensions: ["g3"]
      },
      "image/gif": {
        source: "iana",
        compressible: false,
        extensions: ["gif"]
      },
      "image/heic": {
        source: "iana",
        extensions: ["heic"]
      },
      "image/heic-sequence": {
        source: "iana",
        extensions: ["heics"]
      },
      "image/heif": {
        source: "iana",
        extensions: ["heif"]
      },
      "image/heif-sequence": {
        source: "iana",
        extensions: ["heifs"]
      },
      "image/hej2k": {
        source: "iana",
        extensions: ["hej2"]
      },
      "image/hsj2": {
        source: "iana",
        extensions: ["hsj2"]
      },
      "image/ief": {
        source: "iana",
        extensions: ["ief"]
      },
      "image/jls": {
        source: "iana",
        extensions: ["jls"]
      },
      "image/jp2": {
        source: "iana",
        compressible: false,
        extensions: ["jp2", "jpg2"]
      },
      "image/jpeg": {
        source: "iana",
        compressible: false,
        extensions: ["jpeg", "jpg", "jpe"]
      },
      "image/jph": {
        source: "iana",
        extensions: ["jph"]
      },
      "image/jphc": {
        source: "iana",
        extensions: ["jhc"]
      },
      "image/jpm": {
        source: "iana",
        compressible: false,
        extensions: ["jpm"]
      },
      "image/jpx": {
        source: "iana",
        compressible: false,
        extensions: ["jpx", "jpf"]
      },
      "image/jxr": {
        source: "iana",
        extensions: ["jxr"]
      },
      "image/jxra": {
        source: "iana",
        extensions: ["jxra"]
      },
      "image/jxrs": {
        source: "iana",
        extensions: ["jxrs"]
      },
      "image/jxs": {
        source: "iana",
        extensions: ["jxs"]
      },
      "image/jxsc": {
        source: "iana",
        extensions: ["jxsc"]
      },
      "image/jxsi": {
        source: "iana",
        extensions: ["jxsi"]
      },
      "image/jxss": {
        source: "iana",
        extensions: ["jxss"]
      },
      "image/ktx": {
        source: "iana",
        extensions: ["ktx"]
      },
      "image/ktx2": {
        source: "iana",
        extensions: ["ktx2"]
      },
      "image/naplps": {
        source: "iana"
      },
      "image/pjpeg": {
        compressible: false
      },
      "image/png": {
        source: "iana",
        compressible: false,
        extensions: ["png"]
      },
      "image/prs.btif": {
        source: "iana",
        extensions: ["btif"]
      },
      "image/prs.pti": {
        source: "iana",
        extensions: ["pti"]
      },
      "image/pwg-raster": {
        source: "iana"
      },
      "image/sgi": {
        source: "apache",
        extensions: ["sgi"]
      },
      "image/svg+xml": {
        source: "iana",
        compressible: true,
        extensions: ["svg", "svgz"]
      },
      "image/t38": {
        source: "iana",
        extensions: ["t38"]
      },
      "image/tiff": {
        source: "iana",
        compressible: false,
        extensions: ["tif", "tiff"]
      },
      "image/tiff-fx": {
        source: "iana",
        extensions: ["tfx"]
      },
      "image/vnd.adobe.photoshop": {
        source: "iana",
        compressible: true,
        extensions: ["psd"]
      },
      "image/vnd.airzip.accelerator.azv": {
        source: "iana",
        extensions: ["azv"]
      },
      "image/vnd.cns.inf2": {
        source: "iana"
      },
      "image/vnd.dece.graphic": {
        source: "iana",
        extensions: ["uvi", "uvvi", "uvg", "uvvg"]
      },
      "image/vnd.djvu": {
        source: "iana",
        extensions: ["djvu", "djv"]
      },
      "image/vnd.dvb.subtitle": {
        source: "iana",
        extensions: ["sub"]
      },
      "image/vnd.dwg": {
        source: "iana",
        extensions: ["dwg"]
      },
      "image/vnd.dxf": {
        source: "iana",
        extensions: ["dxf"]
      },
      "image/vnd.fastbidsheet": {
        source: "iana",
        extensions: ["fbs"]
      },
      "image/vnd.fpx": {
        source: "iana",
        extensions: ["fpx"]
      },
      "image/vnd.fst": {
        source: "iana",
        extensions: ["fst"]
      },
      "image/vnd.fujixerox.edmics-mmr": {
        source: "iana",
        extensions: ["mmr"]
      },
      "image/vnd.fujixerox.edmics-rlc": {
        source: "iana",
        extensions: ["rlc"]
      },
      "image/vnd.globalgraphics.pgb": {
        source: "iana"
      },
      "image/vnd.microsoft.icon": {
        source: "iana",
        compressible: true,
        extensions: ["ico"]
      },
      "image/vnd.mix": {
        source: "iana"
      },
      "image/vnd.mozilla.apng": {
        source: "iana"
      },
      "image/vnd.ms-dds": {
        compressible: true,
        extensions: ["dds"]
      },
      "image/vnd.ms-modi": {
        source: "iana",
        extensions: ["mdi"]
      },
      "image/vnd.ms-photo": {
        source: "apache",
        extensions: ["wdp"]
      },
      "image/vnd.net-fpx": {
        source: "iana",
        extensions: ["npx"]
      },
      "image/vnd.pco.b16": {
        source: "iana",
        extensions: ["b16"]
      },
      "image/vnd.radiance": {
        source: "iana"
      },
      "image/vnd.sealed.png": {
        source: "iana"
      },
      "image/vnd.sealedmedia.softseal.gif": {
        source: "iana"
      },
      "image/vnd.sealedmedia.softseal.jpg": {
        source: "iana"
      },
      "image/vnd.svf": {
        source: "iana"
      },
      "image/vnd.tencent.tap": {
        source: "iana",
        extensions: ["tap"]
      },
      "image/vnd.valve.source.texture": {
        source: "iana",
        extensions: ["vtf"]
      },
      "image/vnd.wap.wbmp": {
        source: "iana",
        extensions: ["wbmp"]
      },
      "image/vnd.xiff": {
        source: "iana",
        extensions: ["xif"]
      },
      "image/vnd.zbrush.pcx": {
        source: "iana",
        extensions: ["pcx"]
      },
      "image/webp": {
        source: "apache",
        extensions: ["webp"]
      },
      "image/wmf": {
        source: "iana",
        extensions: ["wmf"]
      },
      "image/x-3ds": {
        source: "apache",
        extensions: ["3ds"]
      },
      "image/x-cmu-raster": {
        source: "apache",
        extensions: ["ras"]
      },
      "image/x-cmx": {
        source: "apache",
        extensions: ["cmx"]
      },
      "image/x-freehand": {
        source: "apache",
        extensions: ["fh", "fhc", "fh4", "fh5", "fh7"]
      },
      "image/x-icon": {
        source: "apache",
        compressible: true,
        extensions: ["ico"]
      },
      "image/x-jng": {
        source: "nginx",
        extensions: ["jng"]
      },
      "image/x-mrsid-image": {
        source: "apache",
        extensions: ["sid"]
      },
      "image/x-ms-bmp": {
        source: "nginx",
        compressible: true,
        extensions: ["bmp"]
      },
      "image/x-pcx": {
        source: "apache",
        extensions: ["pcx"]
      },
      "image/x-pict": {
        source: "apache",
        extensions: ["pic", "pct"]
      },
      "image/x-portable-anymap": {
        source: "apache",
        extensions: ["pnm"]
      },
      "image/x-portable-bitmap": {
        source: "apache",
        extensions: ["pbm"]
      },
      "image/x-portable-graymap": {
        source: "apache",
        extensions: ["pgm"]
      },
      "image/x-portable-pixmap": {
        source: "apache",
        extensions: ["ppm"]
      },
      "image/x-rgb": {
        source: "apache",
        extensions: ["rgb"]
      },
      "image/x-tga": {
        source: "apache",
        extensions: ["tga"]
      },
      "image/x-xbitmap": {
        source: "apache",
        extensions: ["xbm"]
      },
      "image/x-xcf": {
        compressible: false
      },
      "image/x-xpixmap": {
        source: "apache",
        extensions: ["xpm"]
      },
      "image/x-xwindowdump": {
        source: "apache",
        extensions: ["xwd"]
      },
      "message/cpim": {
        source: "iana"
      },
      "message/delivery-status": {
        source: "iana"
      },
      "message/disposition-notification": {
        source: "iana",
        extensions: [
          "disposition-notification"
        ]
      },
      "message/external-body": {
        source: "iana"
      },
      "message/feedback-report": {
        source: "iana"
      },
      "message/global": {
        source: "iana",
        extensions: ["u8msg"]
      },
      "message/global-delivery-status": {
        source: "iana",
        extensions: ["u8dsn"]
      },
      "message/global-disposition-notification": {
        source: "iana",
        extensions: ["u8mdn"]
      },
      "message/global-headers": {
        source: "iana",
        extensions: ["u8hdr"]
      },
      "message/http": {
        source: "iana",
        compressible: false
      },
      "message/imdn+xml": {
        source: "iana",
        compressible: true
      },
      "message/news": {
        source: "iana"
      },
      "message/partial": {
        source: "iana",
        compressible: false
      },
      "message/rfc822": {
        source: "iana",
        compressible: true,
        extensions: ["eml", "mime"]
      },
      "message/s-http": {
        source: "iana"
      },
      "message/sip": {
        source: "iana"
      },
      "message/sipfrag": {
        source: "iana"
      },
      "message/tracking-status": {
        source: "iana"
      },
      "message/vnd.si.simp": {
        source: "iana"
      },
      "message/vnd.wfa.wsc": {
        source: "iana",
        extensions: ["wsc"]
      },
      "model/3mf": {
        source: "iana",
        extensions: ["3mf"]
      },
      "model/e57": {
        source: "iana"
      },
      "model/gltf+json": {
        source: "iana",
        compressible: true,
        extensions: ["gltf"]
      },
      "model/gltf-binary": {
        source: "iana",
        compressible: true,
        extensions: ["glb"]
      },
      "model/iges": {
        source: "iana",
        compressible: false,
        extensions: ["igs", "iges"]
      },
      "model/mesh": {
        source: "iana",
        compressible: false,
        extensions: ["msh", "mesh", "silo"]
      },
      "model/mtl": {
        source: "iana",
        extensions: ["mtl"]
      },
      "model/obj": {
        source: "iana",
        extensions: ["obj"]
      },
      "model/step": {
        source: "iana"
      },
      "model/step+xml": {
        source: "iana",
        compressible: true,
        extensions: ["stpx"]
      },
      "model/step+zip": {
        source: "iana",
        compressible: false,
        extensions: ["stpz"]
      },
      "model/step-xml+zip": {
        source: "iana",
        compressible: false,
        extensions: ["stpxz"]
      },
      "model/stl": {
        source: "iana",
        extensions: ["stl"]
      },
      "model/vnd.collada+xml": {
        source: "iana",
        compressible: true,
        extensions: ["dae"]
      },
      "model/vnd.dwf": {
        source: "iana",
        extensions: ["dwf"]
      },
      "model/vnd.flatland.3dml": {
        source: "iana"
      },
      "model/vnd.gdl": {
        source: "iana",
        extensions: ["gdl"]
      },
      "model/vnd.gs-gdl": {
        source: "apache"
      },
      "model/vnd.gs.gdl": {
        source: "iana"
      },
      "model/vnd.gtw": {
        source: "iana",
        extensions: ["gtw"]
      },
      "model/vnd.moml+xml": {
        source: "iana",
        compressible: true
      },
      "model/vnd.mts": {
        source: "iana",
        extensions: ["mts"]
      },
      "model/vnd.opengex": {
        source: "iana",
        extensions: ["ogex"]
      },
      "model/vnd.parasolid.transmit.binary": {
        source: "iana",
        extensions: ["x_b"]
      },
      "model/vnd.parasolid.transmit.text": {
        source: "iana",
        extensions: ["x_t"]
      },
      "model/vnd.pytha.pyox": {
        source: "iana"
      },
      "model/vnd.rosette.annotated-data-model": {
        source: "iana"
      },
      "model/vnd.sap.vds": {
        source: "iana",
        extensions: ["vds"]
      },
      "model/vnd.usdz+zip": {
        source: "iana",
        compressible: false,
        extensions: ["usdz"]
      },
      "model/vnd.valve.source.compiled-map": {
        source: "iana",
        extensions: ["bsp"]
      },
      "model/vnd.vtu": {
        source: "iana",
        extensions: ["vtu"]
      },
      "model/vrml": {
        source: "iana",
        compressible: false,
        extensions: ["wrl", "vrml"]
      },
      "model/x3d+binary": {
        source: "apache",
        compressible: false,
        extensions: ["x3db", "x3dbz"]
      },
      "model/x3d+fastinfoset": {
        source: "iana",
        extensions: ["x3db"]
      },
      "model/x3d+vrml": {
        source: "apache",
        compressible: false,
        extensions: ["x3dv", "x3dvz"]
      },
      "model/x3d+xml": {
        source: "iana",
        compressible: true,
        extensions: ["x3d", "x3dz"]
      },
      "model/x3d-vrml": {
        source: "iana",
        extensions: ["x3dv"]
      },
      "multipart/alternative": {
        source: "iana",
        compressible: false
      },
      "multipart/appledouble": {
        source: "iana"
      },
      "multipart/byteranges": {
        source: "iana"
      },
      "multipart/digest": {
        source: "iana"
      },
      "multipart/encrypted": {
        source: "iana",
        compressible: false
      },
      "multipart/form-data": {
        source: "iana",
        compressible: false
      },
      "multipart/header-set": {
        source: "iana"
      },
      "multipart/mixed": {
        source: "iana"
      },
      "multipart/multilingual": {
        source: "iana"
      },
      "multipart/parallel": {
        source: "iana"
      },
      "multipart/related": {
        source: "iana",
        compressible: false
      },
      "multipart/report": {
        source: "iana"
      },
      "multipart/signed": {
        source: "iana",
        compressible: false
      },
      "multipart/vnd.bint.med-plus": {
        source: "iana"
      },
      "multipart/voice-message": {
        source: "iana"
      },
      "multipart/x-mixed-replace": {
        source: "iana"
      },
      "text/1d-interleaved-parityfec": {
        source: "iana"
      },
      "text/cache-manifest": {
        source: "iana",
        compressible: true,
        extensions: ["appcache", "manifest"]
      },
      "text/calendar": {
        source: "iana",
        extensions: ["ics", "ifb"]
      },
      "text/calender": {
        compressible: true
      },
      "text/cmd": {
        compressible: true
      },
      "text/coffeescript": {
        extensions: ["coffee", "litcoffee"]
      },
      "text/cql": {
        source: "iana"
      },
      "text/cql-expression": {
        source: "iana"
      },
      "text/cql-identifier": {
        source: "iana"
      },
      "text/css": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["css"]
      },
      "text/csv": {
        source: "iana",
        compressible: true,
        extensions: ["csv"]
      },
      "text/csv-schema": {
        source: "iana"
      },
      "text/directory": {
        source: "iana"
      },
      "text/dns": {
        source: "iana"
      },
      "text/ecmascript": {
        source: "iana"
      },
      "text/encaprtp": {
        source: "iana"
      },
      "text/enriched": {
        source: "iana"
      },
      "text/fhirpath": {
        source: "iana"
      },
      "text/flexfec": {
        source: "iana"
      },
      "text/fwdred": {
        source: "iana"
      },
      "text/gff3": {
        source: "iana"
      },
      "text/grammar-ref-list": {
        source: "iana"
      },
      "text/html": {
        source: "iana",
        compressible: true,
        extensions: ["html", "htm", "shtml"]
      },
      "text/jade": {
        extensions: ["jade"]
      },
      "text/javascript": {
        source: "iana",
        compressible: true
      },
      "text/jcr-cnd": {
        source: "iana"
      },
      "text/jsx": {
        compressible: true,
        extensions: ["jsx"]
      },
      "text/less": {
        compressible: true,
        extensions: ["less"]
      },
      "text/markdown": {
        source: "iana",
        compressible: true,
        extensions: ["markdown", "md"]
      },
      "text/mathml": {
        source: "nginx",
        extensions: ["mml"]
      },
      "text/mdx": {
        compressible: true,
        extensions: ["mdx"]
      },
      "text/mizar": {
        source: "iana"
      },
      "text/n3": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["n3"]
      },
      "text/parameters": {
        source: "iana",
        charset: "UTF-8"
      },
      "text/parityfec": {
        source: "iana"
      },
      "text/plain": {
        source: "iana",
        compressible: true,
        extensions: ["txt", "text", "conf", "def", "list", "log", "in", "ini"]
      },
      "text/provenance-notation": {
        source: "iana",
        charset: "UTF-8"
      },
      "text/prs.fallenstein.rst": {
        source: "iana"
      },
      "text/prs.lines.tag": {
        source: "iana",
        extensions: ["dsc"]
      },
      "text/prs.prop.logic": {
        source: "iana"
      },
      "text/raptorfec": {
        source: "iana"
      },
      "text/red": {
        source: "iana"
      },
      "text/rfc822-headers": {
        source: "iana"
      },
      "text/richtext": {
        source: "iana",
        compressible: true,
        extensions: ["rtx"]
      },
      "text/rtf": {
        source: "iana",
        compressible: true,
        extensions: ["rtf"]
      },
      "text/rtp-enc-aescm128": {
        source: "iana"
      },
      "text/rtploopback": {
        source: "iana"
      },
      "text/rtx": {
        source: "iana"
      },
      "text/sgml": {
        source: "iana",
        extensions: ["sgml", "sgm"]
      },
      "text/shaclc": {
        source: "iana"
      },
      "text/shex": {
        source: "iana",
        extensions: ["shex"]
      },
      "text/slim": {
        extensions: ["slim", "slm"]
      },
      "text/spdx": {
        source: "iana",
        extensions: ["spdx"]
      },
      "text/strings": {
        source: "iana"
      },
      "text/stylus": {
        extensions: ["stylus", "styl"]
      },
      "text/t140": {
        source: "iana"
      },
      "text/tab-separated-values": {
        source: "iana",
        compressible: true,
        extensions: ["tsv"]
      },
      "text/troff": {
        source: "iana",
        extensions: ["t", "tr", "roff", "man", "me", "ms"]
      },
      "text/turtle": {
        source: "iana",
        charset: "UTF-8",
        extensions: ["ttl"]
      },
      "text/ulpfec": {
        source: "iana"
      },
      "text/uri-list": {
        source: "iana",
        compressible: true,
        extensions: ["uri", "uris", "urls"]
      },
      "text/vcard": {
        source: "iana",
        compressible: true,
        extensions: ["vcard"]
      },
      "text/vnd.a": {
        source: "iana"
      },
      "text/vnd.abc": {
        source: "iana"
      },
      "text/vnd.ascii-art": {
        source: "iana"
      },
      "text/vnd.curl": {
        source: "iana",
        extensions: ["curl"]
      },
      "text/vnd.curl.dcurl": {
        source: "apache",
        extensions: ["dcurl"]
      },
      "text/vnd.curl.mcurl": {
        source: "apache",
        extensions: ["mcurl"]
      },
      "text/vnd.curl.scurl": {
        source: "apache",
        extensions: ["scurl"]
      },
      "text/vnd.debian.copyright": {
        source: "iana",
        charset: "UTF-8"
      },
      "text/vnd.dmclientscript": {
        source: "iana"
      },
      "text/vnd.dvb.subtitle": {
        source: "iana",
        extensions: ["sub"]
      },
      "text/vnd.esmertec.theme-descriptor": {
        source: "iana",
        charset: "UTF-8"
      },
      "text/vnd.familysearch.gedcom": {
        source: "iana",
        extensions: ["ged"]
      },
      "text/vnd.ficlab.flt": {
        source: "iana"
      },
      "text/vnd.fly": {
        source: "iana",
        extensions: ["fly"]
      },
      "text/vnd.fmi.flexstor": {
        source: "iana",
        extensions: ["flx"]
      },
      "text/vnd.gml": {
        source: "iana"
      },
      "text/vnd.graphviz": {
        source: "iana",
        extensions: ["gv"]
      },
      "text/vnd.hans": {
        source: "iana"
      },
      "text/vnd.hgl": {
        source: "iana"
      },
      "text/vnd.in3d.3dml": {
        source: "iana",
        extensions: ["3dml"]
      },
      "text/vnd.in3d.spot": {
        source: "iana",
        extensions: ["spot"]
      },
      "text/vnd.iptc.newsml": {
        source: "iana"
      },
      "text/vnd.iptc.nitf": {
        source: "iana"
      },
      "text/vnd.latex-z": {
        source: "iana"
      },
      "text/vnd.motorola.reflex": {
        source: "iana"
      },
      "text/vnd.ms-mediapackage": {
        source: "iana"
      },
      "text/vnd.net2phone.commcenter.command": {
        source: "iana"
      },
      "text/vnd.radisys.msml-basic-layout": {
        source: "iana"
      },
      "text/vnd.senx.warpscript": {
        source: "iana"
      },
      "text/vnd.si.uricatalogue": {
        source: "iana"
      },
      "text/vnd.sosi": {
        source: "iana"
      },
      "text/vnd.sun.j2me.app-descriptor": {
        source: "iana",
        charset: "UTF-8",
        extensions: ["jad"]
      },
      "text/vnd.trolltech.linguist": {
        source: "iana",
        charset: "UTF-8"
      },
      "text/vnd.wap.si": {
        source: "iana"
      },
      "text/vnd.wap.sl": {
        source: "iana"
      },
      "text/vnd.wap.wml": {
        source: "iana",
        extensions: ["wml"]
      },
      "text/vnd.wap.wmlscript": {
        source: "iana",
        extensions: ["wmls"]
      },
      "text/vtt": {
        source: "iana",
        charset: "UTF-8",
        compressible: true,
        extensions: ["vtt"]
      },
      "text/x-asm": {
        source: "apache",
        extensions: ["s", "asm"]
      },
      "text/x-c": {
        source: "apache",
        extensions: ["c", "cc", "cxx", "cpp", "h", "hh", "dic"]
      },
      "text/x-component": {
        source: "nginx",
        extensions: ["htc"]
      },
      "text/x-fortran": {
        source: "apache",
        extensions: ["f", "for", "f77", "f90"]
      },
      "text/x-gwt-rpc": {
        compressible: true
      },
      "text/x-handlebars-template": {
        extensions: ["hbs"]
      },
      "text/x-java-source": {
        source: "apache",
        extensions: ["java"]
      },
      "text/x-jquery-tmpl": {
        compressible: true
      },
      "text/x-lua": {
        extensions: ["lua"]
      },
      "text/x-markdown": {
        compressible: true,
        extensions: ["mkd"]
      },
      "text/x-nfo": {
        source: "apache",
        extensions: ["nfo"]
      },
      "text/x-opml": {
        source: "apache",
        extensions: ["opml"]
      },
      "text/x-org": {
        compressible: true,
        extensions: ["org"]
      },
      "text/x-pascal": {
        source: "apache",
        extensions: ["p", "pas"]
      },
      "text/x-processing": {
        compressible: true,
        extensions: ["pde"]
      },
      "text/x-sass": {
        extensions: ["sass"]
      },
      "text/x-scss": {
        extensions: ["scss"]
      },
      "text/x-setext": {
        source: "apache",
        extensions: ["etx"]
      },
      "text/x-sfv": {
        source: "apache",
        extensions: ["sfv"]
      },
      "text/x-suse-ymp": {
        compressible: true,
        extensions: ["ymp"]
      },
      "text/x-uuencode": {
        source: "apache",
        extensions: ["uu"]
      },
      "text/x-vcalendar": {
        source: "apache",
        extensions: ["vcs"]
      },
      "text/x-vcard": {
        source: "apache",
        extensions: ["vcf"]
      },
      "text/xml": {
        source: "iana",
        compressible: true,
        extensions: ["xml"]
      },
      "text/xml-external-parsed-entity": {
        source: "iana"
      },
      "text/yaml": {
        compressible: true,
        extensions: ["yaml", "yml"]
      },
      "video/1d-interleaved-parityfec": {
        source: "iana"
      },
      "video/3gpp": {
        source: "iana",
        extensions: ["3gp", "3gpp"]
      },
      "video/3gpp-tt": {
        source: "iana"
      },
      "video/3gpp2": {
        source: "iana",
        extensions: ["3g2"]
      },
      "video/av1": {
        source: "iana"
      },
      "video/bmpeg": {
        source: "iana"
      },
      "video/bt656": {
        source: "iana"
      },
      "video/celb": {
        source: "iana"
      },
      "video/dv": {
        source: "iana"
      },
      "video/encaprtp": {
        source: "iana"
      },
      "video/ffv1": {
        source: "iana"
      },
      "video/flexfec": {
        source: "iana"
      },
      "video/h261": {
        source: "iana",
        extensions: ["h261"]
      },
      "video/h263": {
        source: "iana",
        extensions: ["h263"]
      },
      "video/h263-1998": {
        source: "iana"
      },
      "video/h263-2000": {
        source: "iana"
      },
      "video/h264": {
        source: "iana",
        extensions: ["h264"]
      },
      "video/h264-rcdo": {
        source: "iana"
      },
      "video/h264-svc": {
        source: "iana"
      },
      "video/h265": {
        source: "iana"
      },
      "video/iso.segment": {
        source: "iana",
        extensions: ["m4s"]
      },
      "video/jpeg": {
        source: "iana",
        extensions: ["jpgv"]
      },
      "video/jpeg2000": {
        source: "iana"
      },
      "video/jpm": {
        source: "apache",
        extensions: ["jpm", "jpgm"]
      },
      "video/jxsv": {
        source: "iana"
      },
      "video/mj2": {
        source: "iana",
        extensions: ["mj2", "mjp2"]
      },
      "video/mp1s": {
        source: "iana"
      },
      "video/mp2p": {
        source: "iana"
      },
      "video/mp2t": {
        source: "iana",
        extensions: ["ts"]
      },
      "video/mp4": {
        source: "iana",
        compressible: false,
        extensions: ["mp4", "mp4v", "mpg4"]
      },
      "video/mp4v-es": {
        source: "iana"
      },
      "video/mpeg": {
        source: "iana",
        compressible: false,
        extensions: ["mpeg", "mpg", "mpe", "m1v", "m2v"]
      },
      "video/mpeg4-generic": {
        source: "iana"
      },
      "video/mpv": {
        source: "iana"
      },
      "video/nv": {
        source: "iana"
      },
      "video/ogg": {
        source: "iana",
        compressible: false,
        extensions: ["ogv"]
      },
      "video/parityfec": {
        source: "iana"
      },
      "video/pointer": {
        source: "iana"
      },
      "video/quicktime": {
        source: "iana",
        compressible: false,
        extensions: ["qt", "mov"]
      },
      "video/raptorfec": {
        source: "iana"
      },
      "video/raw": {
        source: "iana"
      },
      "video/rtp-enc-aescm128": {
        source: "iana"
      },
      "video/rtploopback": {
        source: "iana"
      },
      "video/rtx": {
        source: "iana"
      },
      "video/scip": {
        source: "iana"
      },
      "video/smpte291": {
        source: "iana"
      },
      "video/smpte292m": {
        source: "iana"
      },
      "video/ulpfec": {
        source: "iana"
      },
      "video/vc1": {
        source: "iana"
      },
      "video/vc2": {
        source: "iana"
      },
      "video/vnd.cctv": {
        source: "iana"
      },
      "video/vnd.dece.hd": {
        source: "iana",
        extensions: ["uvh", "uvvh"]
      },
      "video/vnd.dece.mobile": {
        source: "iana",
        extensions: ["uvm", "uvvm"]
      },
      "video/vnd.dece.mp4": {
        source: "iana"
      },
      "video/vnd.dece.pd": {
        source: "iana",
        extensions: ["uvp", "uvvp"]
      },
      "video/vnd.dece.sd": {
        source: "iana",
        extensions: ["uvs", "uvvs"]
      },
      "video/vnd.dece.video": {
        source: "iana",
        extensions: ["uvv", "uvvv"]
      },
      "video/vnd.directv.mpeg": {
        source: "iana"
      },
      "video/vnd.directv.mpeg-tts": {
        source: "iana"
      },
      "video/vnd.dlna.mpeg-tts": {
        source: "iana"
      },
      "video/vnd.dvb.file": {
        source: "iana",
        extensions: ["dvb"]
      },
      "video/vnd.fvt": {
        source: "iana",
        extensions: ["fvt"]
      },
      "video/vnd.hns.video": {
        source: "iana"
      },
      "video/vnd.iptvforum.1dparityfec-1010": {
        source: "iana"
      },
      "video/vnd.iptvforum.1dparityfec-2005": {
        source: "iana"
      },
      "video/vnd.iptvforum.2dparityfec-1010": {
        source: "iana"
      },
      "video/vnd.iptvforum.2dparityfec-2005": {
        source: "iana"
      },
      "video/vnd.iptvforum.ttsavc": {
        source: "iana"
      },
      "video/vnd.iptvforum.ttsmpeg2": {
        source: "iana"
      },
      "video/vnd.motorola.video": {
        source: "iana"
      },
      "video/vnd.motorola.videop": {
        source: "iana"
      },
      "video/vnd.mpegurl": {
        source: "iana",
        extensions: ["mxu", "m4u"]
      },
      "video/vnd.ms-playready.media.pyv": {
        source: "iana",
        extensions: ["pyv"]
      },
      "video/vnd.nokia.interleaved-multimedia": {
        source: "iana"
      },
      "video/vnd.nokia.mp4vr": {
        source: "iana"
      },
      "video/vnd.nokia.videovoip": {
        source: "iana"
      },
      "video/vnd.objectvideo": {
        source: "iana"
      },
      "video/vnd.radgamettools.bink": {
        source: "iana"
      },
      "video/vnd.radgamettools.smacker": {
        source: "iana"
      },
      "video/vnd.sealed.mpeg1": {
        source: "iana"
      },
      "video/vnd.sealed.mpeg4": {
        source: "iana"
      },
      "video/vnd.sealed.swf": {
        source: "iana"
      },
      "video/vnd.sealedmedia.softseal.mov": {
        source: "iana"
      },
      "video/vnd.uvvu.mp4": {
        source: "iana",
        extensions: ["uvu", "uvvu"]
      },
      "video/vnd.vivo": {
        source: "iana",
        extensions: ["viv"]
      },
      "video/vnd.youtube.yt": {
        source: "iana"
      },
      "video/vp8": {
        source: "iana"
      },
      "video/vp9": {
        source: "iana"
      },
      "video/webm": {
        source: "apache",
        compressible: false,
        extensions: ["webm"]
      },
      "video/x-f4v": {
        source: "apache",
        extensions: ["f4v"]
      },
      "video/x-fli": {
        source: "apache",
        extensions: ["fli"]
      },
      "video/x-flv": {
        source: "apache",
        compressible: false,
        extensions: ["flv"]
      },
      "video/x-m4v": {
        source: "apache",
        extensions: ["m4v"]
      },
      "video/x-matroska": {
        source: "apache",
        compressible: false,
        extensions: ["mkv", "mk3d", "mks"]
      },
      "video/x-mng": {
        source: "apache",
        extensions: ["mng"]
      },
      "video/x-ms-asf": {
        source: "apache",
        extensions: ["asf", "asx"]
      },
      "video/x-ms-vob": {
        source: "apache",
        extensions: ["vob"]
      },
      "video/x-ms-wm": {
        source: "apache",
        extensions: ["wm"]
      },
      "video/x-ms-wmv": {
        source: "apache",
        compressible: false,
        extensions: ["wmv"]
      },
      "video/x-ms-wmx": {
        source: "apache",
        extensions: ["wmx"]
      },
      "video/x-ms-wvx": {
        source: "apache",
        extensions: ["wvx"]
      },
      "video/x-msvideo": {
        source: "apache",
        extensions: ["avi"]
      },
      "video/x-sgi-movie": {
        source: "apache",
        extensions: ["movie"]
      },
      "video/x-smv": {
        source: "apache",
        extensions: ["smv"]
      },
      "x-conference/x-cooltalk": {
        source: "apache",
        extensions: ["ice"]
      },
      "x-shader/x-fragment": {
        compressible: true
      },
      "x-shader/x-vertex": {
        compressible: true
      }
    };
  }
});

// ../zhifa/node_modules/mime-db/index.js
var require_mime_db = __commonJS({
  "../zhifa/node_modules/mime-db/index.js"(exports2, module2) {
    module2.exports = require_db();
  }
});

// ../zhifa/node_modules/mime-types/index.js
var require_mime_types = __commonJS({
  "../zhifa/node_modules/mime-types/index.js"(exports2) {
    "use strict";
    var db = require_mime_db();
    var extname = require("path").extname;
    var EXTRACT_TYPE_REGEXP = /^\s*([^;\s]*)(?:;|\s|$)/;
    var TEXT_TYPE_REGEXP = /^text\//i;
    exports2.charset = charset;
    exports2.charsets = { lookup: charset };
    exports2.contentType = contentType;
    exports2.extension = extension;
    exports2.extensions = /* @__PURE__ */ Object.create(null);
    exports2.lookup = lookup;
    exports2.types = /* @__PURE__ */ Object.create(null);
    populateMaps(exports2.extensions, exports2.types);
    function charset(type) {
      if (!type || typeof type !== "string") {
        return false;
      }
      var match = EXTRACT_TYPE_REGEXP.exec(type);
      var mime = match && db[match[1].toLowerCase()];
      if (mime && mime.charset) {
        return mime.charset;
      }
      if (match && TEXT_TYPE_REGEXP.test(match[1])) {
        return "UTF-8";
      }
      return false;
    }
    function contentType(str) {
      if (!str || typeof str !== "string") {
        return false;
      }
      var mime = str.indexOf("/") === -1 ? exports2.lookup(str) : str;
      if (!mime) {
        return false;
      }
      if (mime.indexOf("charset") === -1) {
        var charset2 = exports2.charset(mime);
        if (charset2) mime += "; charset=" + charset2.toLowerCase();
      }
      return mime;
    }
    function extension(type) {
      if (!type || typeof type !== "string") {
        return false;
      }
      var match = EXTRACT_TYPE_REGEXP.exec(type);
      var exts = match && exports2.extensions[match[1].toLowerCase()];
      if (!exts || !exts.length) {
        return false;
      }
      return exts[0];
    }
    function lookup(path) {
      if (!path || typeof path !== "string") {
        return false;
      }
      var extension2 = extname("x." + path).toLowerCase().substr(1);
      if (!extension2) {
        return false;
      }
      return exports2.types[extension2] || false;
    }
    function populateMaps(extensions, types) {
      var preference = ["nginx", "apache", void 0, "iana"];
      Object.keys(db).forEach(function forEachMimeType(type) {
        var mime = db[type];
        var exts = mime.extensions;
        if (!exts || !exts.length) {
          return;
        }
        extensions[type] = exts;
        for (var i = 0; i < exts.length; i++) {
          var extension2 = exts[i];
          if (types[extension2]) {
            var from = preference.indexOf(db[types[extension2]].source);
            var to = preference.indexOf(mime.source);
            if (types[extension2] !== "application/octet-stream" && (from > to || from === to && types[extension2].substr(0, 12) === "application/")) {
              continue;
            }
          }
          types[extension2] = type;
        }
      });
    }
  }
});

// ../zhifa/node_modules/asynckit/lib/defer.js
var require_defer = __commonJS({
  "../zhifa/node_modules/asynckit/lib/defer.js"(exports2, module2) {
    module2.exports = defer;
    function defer(fn) {
      var nextTick = typeof setImmediate == "function" ? setImmediate : typeof process == "object" && typeof process.nextTick == "function" ? process.nextTick : null;
      if (nextTick) {
        nextTick(fn);
      } else {
        setTimeout(fn, 0);
      }
    }
  }
});

// ../zhifa/node_modules/asynckit/lib/async.js
var require_async = __commonJS({
  "../zhifa/node_modules/asynckit/lib/async.js"(exports2, module2) {
    var defer = require_defer();
    module2.exports = async;
    function async(callback) {
      var isAsync = false;
      defer(function() {
        isAsync = true;
      });
      return function async_callback(err, result) {
        if (isAsync) {
          callback(err, result);
        } else {
          defer(function nextTick_callback() {
            callback(err, result);
          });
        }
      };
    }
  }
});

// ../zhifa/node_modules/asynckit/lib/abort.js
var require_abort = __commonJS({
  "../zhifa/node_modules/asynckit/lib/abort.js"(exports2, module2) {
    module2.exports = abort;
    function abort(state) {
      Object.keys(state.jobs).forEach(clean.bind(state));
      state.jobs = {};
    }
    function clean(key) {
      if (typeof this.jobs[key] == "function") {
        this.jobs[key]();
      }
    }
  }
});

// ../zhifa/node_modules/asynckit/lib/iterate.js
var require_iterate = __commonJS({
  "../zhifa/node_modules/asynckit/lib/iterate.js"(exports2, module2) {
    var async = require_async();
    var abort = require_abort();
    module2.exports = iterate;
    function iterate(list, iterator, state, callback) {
      var key = state["keyedList"] ? state["keyedList"][state.index] : state.index;
      state.jobs[key] = runJob(iterator, key, list[key], function(error, output) {
        if (!(key in state.jobs)) {
          return;
        }
        delete state.jobs[key];
        if (error) {
          abort(state);
        } else {
          state.results[key] = output;
        }
        callback(error, state.results);
      });
    }
    function runJob(iterator, key, item, callback) {
      var aborter;
      if (iterator.length == 2) {
        aborter = iterator(item, async(callback));
      } else {
        aborter = iterator(item, key, async(callback));
      }
      return aborter;
    }
  }
});

// ../zhifa/node_modules/asynckit/lib/state.js
var require_state = __commonJS({
  "../zhifa/node_modules/asynckit/lib/state.js"(exports2, module2) {
    module2.exports = state;
    function state(list, sortMethod) {
      var isNamedList = !Array.isArray(list), initState = {
        index: 0,
        keyedList: isNamedList || sortMethod ? Object.keys(list) : null,
        jobs: {},
        results: isNamedList ? {} : [],
        size: isNamedList ? Object.keys(list).length : list.length
      };
      if (sortMethod) {
        initState.keyedList.sort(isNamedList ? sortMethod : function(a, b) {
          return sortMethod(list[a], list[b]);
        });
      }
      return initState;
    }
  }
});

// ../zhifa/node_modules/asynckit/lib/terminator.js
var require_terminator = __commonJS({
  "../zhifa/node_modules/asynckit/lib/terminator.js"(exports2, module2) {
    var abort = require_abort();
    var async = require_async();
    module2.exports = terminator;
    function terminator(callback) {
      if (!Object.keys(this.jobs).length) {
        return;
      }
      this.index = this.size;
      abort(this);
      async(callback)(null, this.results);
    }
  }
});

// ../zhifa/node_modules/asynckit/parallel.js
var require_parallel = __commonJS({
  "../zhifa/node_modules/asynckit/parallel.js"(exports2, module2) {
    var iterate = require_iterate();
    var initState = require_state();
    var terminator = require_terminator();
    module2.exports = parallel;
    function parallel(list, iterator, callback) {
      var state = initState(list);
      while (state.index < (state["keyedList"] || list).length) {
        iterate(list, iterator, state, function(error, result) {
          if (error) {
            callback(error, result);
            return;
          }
          if (Object.keys(state.jobs).length === 0) {
            callback(null, state.results);
            return;
          }
        });
        state.index++;
      }
      return terminator.bind(state, callback);
    }
  }
});

// ../zhifa/node_modules/asynckit/serialOrdered.js
var require_serialOrdered = __commonJS({
  "../zhifa/node_modules/asynckit/serialOrdered.js"(exports2, module2) {
    var iterate = require_iterate();
    var initState = require_state();
    var terminator = require_terminator();
    module2.exports = serialOrdered;
    module2.exports.ascending = ascending;
    module2.exports.descending = descending;
    function serialOrdered(list, iterator, sortMethod, callback) {
      var state = initState(list, sortMethod);
      iterate(list, iterator, state, function iteratorHandler(error, result) {
        if (error) {
          callback(error, result);
          return;
        }
        state.index++;
        if (state.index < (state["keyedList"] || list).length) {
          iterate(list, iterator, state, iteratorHandler);
          return;
        }
        callback(null, state.results);
      });
      return terminator.bind(state, callback);
    }
    function ascending(a, b) {
      return a < b ? -1 : a > b ? 1 : 0;
    }
    function descending(a, b) {
      return -1 * ascending(a, b);
    }
  }
});

// ../zhifa/node_modules/asynckit/serial.js
var require_serial = __commonJS({
  "../zhifa/node_modules/asynckit/serial.js"(exports2, module2) {
    var serialOrdered = require_serialOrdered();
    module2.exports = serial;
    function serial(list, iterator, callback) {
      return serialOrdered(list, iterator, null, callback);
    }
  }
});

// ../zhifa/node_modules/asynckit/index.js
var require_asynckit = __commonJS({
  "../zhifa/node_modules/asynckit/index.js"(exports2, module2) {
    module2.exports = {
      parallel: require_parallel(),
      serial: require_serial(),
      serialOrdered: require_serialOrdered()
    };
  }
});

// ../zhifa/node_modules/es-object-atoms/index.js
var require_es_object_atoms = __commonJS({
  "../zhifa/node_modules/es-object-atoms/index.js"(exports2, module2) {
    "use strict";
    module2.exports = Object;
  }
});

// ../zhifa/node_modules/es-errors/index.js
var require_es_errors = __commonJS({
  "../zhifa/node_modules/es-errors/index.js"(exports2, module2) {
    "use strict";
    module2.exports = Error;
  }
});

// ../zhifa/node_modules/es-errors/eval.js
var require_eval = __commonJS({
  "../zhifa/node_modules/es-errors/eval.js"(exports2, module2) {
    "use strict";
    module2.exports = EvalError;
  }
});

// ../zhifa/node_modules/es-errors/range.js
var require_range = __commonJS({
  "../zhifa/node_modules/es-errors/range.js"(exports2, module2) {
    "use strict";
    module2.exports = RangeError;
  }
});

// ../zhifa/node_modules/es-errors/ref.js
var require_ref = __commonJS({
  "../zhifa/node_modules/es-errors/ref.js"(exports2, module2) {
    "use strict";
    module2.exports = ReferenceError;
  }
});

// ../zhifa/node_modules/es-errors/syntax.js
var require_syntax = __commonJS({
  "../zhifa/node_modules/es-errors/syntax.js"(exports2, module2) {
    "use strict";
    module2.exports = SyntaxError;
  }
});

// ../zhifa/node_modules/es-errors/type.js
var require_type = __commonJS({
  "../zhifa/node_modules/es-errors/type.js"(exports2, module2) {
    "use strict";
    module2.exports = TypeError;
  }
});

// ../zhifa/node_modules/es-errors/uri.js
var require_uri = __commonJS({
  "../zhifa/node_modules/es-errors/uri.js"(exports2, module2) {
    "use strict";
    module2.exports = URIError;
  }
});

// ../zhifa/node_modules/math-intrinsics/abs.js
var require_abs = __commonJS({
  "../zhifa/node_modules/math-intrinsics/abs.js"(exports2, module2) {
    "use strict";
    module2.exports = Math.abs;
  }
});

// ../zhifa/node_modules/math-intrinsics/floor.js
var require_floor = __commonJS({
  "../zhifa/node_modules/math-intrinsics/floor.js"(exports2, module2) {
    "use strict";
    module2.exports = Math.floor;
  }
});

// ../zhifa/node_modules/math-intrinsics/max.js
var require_max = __commonJS({
  "../zhifa/node_modules/math-intrinsics/max.js"(exports2, module2) {
    "use strict";
    module2.exports = Math.max;
  }
});

// ../zhifa/node_modules/math-intrinsics/min.js
var require_min = __commonJS({
  "../zhifa/node_modules/math-intrinsics/min.js"(exports2, module2) {
    "use strict";
    module2.exports = Math.min;
  }
});

// ../zhifa/node_modules/math-intrinsics/pow.js
var require_pow = __commonJS({
  "../zhifa/node_modules/math-intrinsics/pow.js"(exports2, module2) {
    "use strict";
    module2.exports = Math.pow;
  }
});

// ../zhifa/node_modules/math-intrinsics/round.js
var require_round = __commonJS({
  "../zhifa/node_modules/math-intrinsics/round.js"(exports2, module2) {
    "use strict";
    module2.exports = Math.round;
  }
});

// ../zhifa/node_modules/math-intrinsics/isNaN.js
var require_isNaN = __commonJS({
  "../zhifa/node_modules/math-intrinsics/isNaN.js"(exports2, module2) {
    "use strict";
    module2.exports = Number.isNaN || function isNaN2(a) {
      return a !== a;
    };
  }
});

// ../zhifa/node_modules/math-intrinsics/sign.js
var require_sign = __commonJS({
  "../zhifa/node_modules/math-intrinsics/sign.js"(exports2, module2) {
    "use strict";
    var $isNaN = require_isNaN();
    module2.exports = function sign(number) {
      if ($isNaN(number) || number === 0) {
        return number;
      }
      return number < 0 ? -1 : 1;
    };
  }
});

// ../zhifa/node_modules/gopd/gOPD.js
var require_gOPD = __commonJS({
  "../zhifa/node_modules/gopd/gOPD.js"(exports2, module2) {
    "use strict";
    module2.exports = Object.getOwnPropertyDescriptor;
  }
});

// ../zhifa/node_modules/gopd/index.js
var require_gopd = __commonJS({
  "../zhifa/node_modules/gopd/index.js"(exports2, module2) {
    "use strict";
    var $gOPD = require_gOPD();
    if ($gOPD) {
      try {
        $gOPD([], "length");
      } catch (e) {
        $gOPD = null;
      }
    }
    module2.exports = $gOPD;
  }
});

// ../zhifa/node_modules/es-define-property/index.js
var require_es_define_property = __commonJS({
  "../zhifa/node_modules/es-define-property/index.js"(exports2, module2) {
    "use strict";
    var $defineProperty = Object.defineProperty || false;
    if ($defineProperty) {
      try {
        $defineProperty({}, "a", { value: 1 });
      } catch (e) {
        $defineProperty = false;
      }
    }
    module2.exports = $defineProperty;
  }
});

// ../zhifa/node_modules/has-symbols/shams.js
var require_shams = __commonJS({
  "../zhifa/node_modules/has-symbols/shams.js"(exports2, module2) {
    "use strict";
    module2.exports = function hasSymbols() {
      if (typeof Symbol !== "function" || typeof Object.getOwnPropertySymbols !== "function") {
        return false;
      }
      if (typeof Symbol.iterator === "symbol") {
        return true;
      }
      var obj = {};
      var sym = /* @__PURE__ */ Symbol("test");
      var symObj = Object(sym);
      if (typeof sym === "string") {
        return false;
      }
      if (Object.prototype.toString.call(sym) !== "[object Symbol]") {
        return false;
      }
      if (Object.prototype.toString.call(symObj) !== "[object Symbol]") {
        return false;
      }
      var symVal = 42;
      obj[sym] = symVal;
      for (var _ in obj) {
        return false;
      }
      if (typeof Object.keys === "function" && Object.keys(obj).length !== 0) {
        return false;
      }
      if (typeof Object.getOwnPropertyNames === "function" && Object.getOwnPropertyNames(obj).length !== 0) {
        return false;
      }
      var syms = Object.getOwnPropertySymbols(obj);
      if (syms.length !== 1 || syms[0] !== sym) {
        return false;
      }
      if (!Object.prototype.propertyIsEnumerable.call(obj, sym)) {
        return false;
      }
      if (typeof Object.getOwnPropertyDescriptor === "function") {
        var descriptor = (
          /** @type {PropertyDescriptor} */
          Object.getOwnPropertyDescriptor(obj, sym)
        );
        if (descriptor.value !== symVal || descriptor.enumerable !== true) {
          return false;
        }
      }
      return true;
    };
  }
});

// ../zhifa/node_modules/has-symbols/index.js
var require_has_symbols = __commonJS({
  "../zhifa/node_modules/has-symbols/index.js"(exports2, module2) {
    "use strict";
    var origSymbol = typeof Symbol !== "undefined" && Symbol;
    var hasSymbolSham = require_shams();
    module2.exports = function hasNativeSymbols() {
      if (typeof origSymbol !== "function") {
        return false;
      }
      if (typeof Symbol !== "function") {
        return false;
      }
      if (typeof origSymbol("foo") !== "symbol") {
        return false;
      }
      if (typeof /* @__PURE__ */ Symbol("bar") !== "symbol") {
        return false;
      }
      return hasSymbolSham();
    };
  }
});

// ../zhifa/node_modules/get-proto/Reflect.getPrototypeOf.js
var require_Reflect_getPrototypeOf = __commonJS({
  "../zhifa/node_modules/get-proto/Reflect.getPrototypeOf.js"(exports2, module2) {
    "use strict";
    module2.exports = typeof Reflect !== "undefined" && Reflect.getPrototypeOf || null;
  }
});

// ../zhifa/node_modules/get-proto/Object.getPrototypeOf.js
var require_Object_getPrototypeOf = __commonJS({
  "../zhifa/node_modules/get-proto/Object.getPrototypeOf.js"(exports2, module2) {
    "use strict";
    var $Object = require_es_object_atoms();
    module2.exports = $Object.getPrototypeOf || null;
  }
});

// ../zhifa/node_modules/function-bind/implementation.js
var require_implementation = __commonJS({
  "../zhifa/node_modules/function-bind/implementation.js"(exports2, module2) {
    "use strict";
    var ERROR_MESSAGE = "Function.prototype.bind called on incompatible ";
    var toStr = Object.prototype.toString;
    var max = Math.max;
    var funcType = "[object Function]";
    var concatty = function concatty2(a, b) {
      var arr = [];
      for (var i = 0; i < a.length; i += 1) {
        arr[i] = a[i];
      }
      for (var j = 0; j < b.length; j += 1) {
        arr[j + a.length] = b[j];
      }
      return arr;
    };
    var slicy = function slicy2(arrLike, offset) {
      var arr = [];
      for (var i = offset || 0, j = 0; i < arrLike.length; i += 1, j += 1) {
        arr[j] = arrLike[i];
      }
      return arr;
    };
    var joiny = function(arr, joiner) {
      var str = "";
      for (var i = 0; i < arr.length; i += 1) {
        str += arr[i];
        if (i + 1 < arr.length) {
          str += joiner;
        }
      }
      return str;
    };
    module2.exports = function bind(that) {
      var target = this;
      if (typeof target !== "function" || toStr.apply(target) !== funcType) {
        throw new TypeError(ERROR_MESSAGE + target);
      }
      var args = slicy(arguments, 1);
      var bound;
      var binder = function() {
        if (this instanceof bound) {
          var result = target.apply(
            this,
            concatty(args, arguments)
          );
          if (Object(result) === result) {
            return result;
          }
          return this;
        }
        return target.apply(
          that,
          concatty(args, arguments)
        );
      };
      var boundLength = max(0, target.length - args.length);
      var boundArgs = [];
      for (var i = 0; i < boundLength; i++) {
        boundArgs[i] = "$" + i;
      }
      bound = Function("binder", "return function (" + joiny(boundArgs, ",") + "){ return binder.apply(this,arguments); }")(binder);
      if (target.prototype) {
        var Empty = function Empty2() {
        };
        Empty.prototype = target.prototype;
        bound.prototype = new Empty();
        Empty.prototype = null;
      }
      return bound;
    };
  }
});

// ../zhifa/node_modules/function-bind/index.js
var require_function_bind = __commonJS({
  "../zhifa/node_modules/function-bind/index.js"(exports2, module2) {
    "use strict";
    var implementation = require_implementation();
    module2.exports = Function.prototype.bind || implementation;
  }
});

// ../zhifa/node_modules/call-bind-apply-helpers/functionCall.js
var require_functionCall = __commonJS({
  "../zhifa/node_modules/call-bind-apply-helpers/functionCall.js"(exports2, module2) {
    "use strict";
    module2.exports = Function.prototype.call;
  }
});

// ../zhifa/node_modules/call-bind-apply-helpers/functionApply.js
var require_functionApply = __commonJS({
  "../zhifa/node_modules/call-bind-apply-helpers/functionApply.js"(exports2, module2) {
    "use strict";
    module2.exports = Function.prototype.apply;
  }
});

// ../zhifa/node_modules/call-bind-apply-helpers/reflectApply.js
var require_reflectApply = __commonJS({
  "../zhifa/node_modules/call-bind-apply-helpers/reflectApply.js"(exports2, module2) {
    "use strict";
    module2.exports = typeof Reflect !== "undefined" && Reflect && Reflect.apply;
  }
});

// ../zhifa/node_modules/call-bind-apply-helpers/actualApply.js
var require_actualApply = __commonJS({
  "../zhifa/node_modules/call-bind-apply-helpers/actualApply.js"(exports2, module2) {
    "use strict";
    var bind = require_function_bind();
    var $apply = require_functionApply();
    var $call = require_functionCall();
    var $reflectApply = require_reflectApply();
    module2.exports = $reflectApply || bind.call($call, $apply);
  }
});

// ../zhifa/node_modules/call-bind-apply-helpers/index.js
var require_call_bind_apply_helpers = __commonJS({
  "../zhifa/node_modules/call-bind-apply-helpers/index.js"(exports2, module2) {
    "use strict";
    var bind = require_function_bind();
    var $TypeError = require_type();
    var $call = require_functionCall();
    var $actualApply = require_actualApply();
    module2.exports = function callBindBasic(args) {
      if (args.length < 1 || typeof args[0] !== "function") {
        throw new $TypeError("a function is required");
      }
      return $actualApply(bind, $call, args);
    };
  }
});

// ../zhifa/node_modules/dunder-proto/get.js
var require_get = __commonJS({
  "../zhifa/node_modules/dunder-proto/get.js"(exports2, module2) {
    "use strict";
    var callBind = require_call_bind_apply_helpers();
    var gOPD = require_gopd();
    var hasProtoAccessor;
    try {
      hasProtoAccessor = /** @type {{ __proto__?: typeof Array.prototype }} */
      [].__proto__ === Array.prototype;
    } catch (e) {
      if (!e || typeof e !== "object" || !("code" in e) || e.code !== "ERR_PROTO_ACCESS") {
        throw e;
      }
    }
    var desc = !!hasProtoAccessor && gOPD && gOPD(
      Object.prototype,
      /** @type {keyof typeof Object.prototype} */
      "__proto__"
    );
    var $Object = Object;
    var $getPrototypeOf = $Object.getPrototypeOf;
    module2.exports = desc && typeof desc.get === "function" ? callBind([desc.get]) : typeof $getPrototypeOf === "function" ? (
      /** @type {import('./get')} */
      function getDunder(value) {
        return $getPrototypeOf(value == null ? value : $Object(value));
      }
    ) : false;
  }
});

// ../zhifa/node_modules/get-proto/index.js
var require_get_proto = __commonJS({
  "../zhifa/node_modules/get-proto/index.js"(exports2, module2) {
    "use strict";
    var reflectGetProto = require_Reflect_getPrototypeOf();
    var originalGetProto = require_Object_getPrototypeOf();
    var getDunderProto = require_get();
    module2.exports = reflectGetProto ? function getProto(O) {
      return reflectGetProto(O);
    } : originalGetProto ? function getProto(O) {
      if (!O || typeof O !== "object" && typeof O !== "function") {
        throw new TypeError("getProto: not an object");
      }
      return originalGetProto(O);
    } : getDunderProto ? function getProto(O) {
      return getDunderProto(O);
    } : null;
  }
});

// ../zhifa/node_modules/hasown/index.js
var require_hasown = __commonJS({
  "../zhifa/node_modules/hasown/index.js"(exports2, module2) {
    "use strict";
    var call = Function.prototype.call;
    var $hasOwn = Object.prototype.hasOwnProperty;
    var bind = require_function_bind();
    module2.exports = bind.call(call, $hasOwn);
  }
});

// ../zhifa/node_modules/get-intrinsic/index.js
var require_get_intrinsic = __commonJS({
  "../zhifa/node_modules/get-intrinsic/index.js"(exports2, module2) {
    "use strict";
    var undefined2;
    var $Object = require_es_object_atoms();
    var $Error = require_es_errors();
    var $EvalError = require_eval();
    var $RangeError = require_range();
    var $ReferenceError = require_ref();
    var $SyntaxError = require_syntax();
    var $TypeError = require_type();
    var $URIError = require_uri();
    var abs = require_abs();
    var floor = require_floor();
    var max = require_max();
    var min = require_min();
    var pow = require_pow();
    var round = require_round();
    var sign = require_sign();
    var $Function = Function;
    var getEvalledConstructor = function(expressionSyntax) {
      try {
        return $Function('"use strict"; return (' + expressionSyntax + ").constructor;")();
      } catch (e) {
      }
    };
    var $gOPD = require_gopd();
    var $defineProperty = require_es_define_property();
    var throwTypeError = function() {
      throw new $TypeError();
    };
    var ThrowTypeError = $gOPD ? (function() {
      try {
        arguments.callee;
        return throwTypeError;
      } catch (calleeThrows) {
        try {
          return $gOPD(arguments, "callee").get;
        } catch (gOPDthrows) {
          return throwTypeError;
        }
      }
    })() : throwTypeError;
    var hasSymbols = require_has_symbols()();
    var getProto = require_get_proto();
    var $ObjectGPO = require_Object_getPrototypeOf();
    var $ReflectGPO = require_Reflect_getPrototypeOf();
    var $apply = require_functionApply();
    var $call = require_functionCall();
    var needsEval = {};
    var TypedArray = typeof Uint8Array === "undefined" || !getProto ? undefined2 : getProto(Uint8Array);
    var INTRINSICS = {
      __proto__: null,
      "%AggregateError%": typeof AggregateError === "undefined" ? undefined2 : AggregateError,
      "%Array%": Array,
      "%ArrayBuffer%": typeof ArrayBuffer === "undefined" ? undefined2 : ArrayBuffer,
      "%ArrayIteratorPrototype%": hasSymbols && getProto ? getProto([][Symbol.iterator]()) : undefined2,
      "%AsyncFromSyncIteratorPrototype%": undefined2,
      "%AsyncFunction%": needsEval,
      "%AsyncGenerator%": needsEval,
      "%AsyncGeneratorFunction%": needsEval,
      "%AsyncIteratorPrototype%": needsEval,
      "%Atomics%": typeof Atomics === "undefined" ? undefined2 : Atomics,
      "%BigInt%": typeof BigInt === "undefined" ? undefined2 : BigInt,
      "%BigInt64Array%": typeof BigInt64Array === "undefined" ? undefined2 : BigInt64Array,
      "%BigUint64Array%": typeof BigUint64Array === "undefined" ? undefined2 : BigUint64Array,
      "%Boolean%": Boolean,
      "%DataView%": typeof DataView === "undefined" ? undefined2 : DataView,
      "%Date%": Date,
      "%decodeURI%": decodeURI,
      "%decodeURIComponent%": decodeURIComponent,
      "%encodeURI%": encodeURI,
      "%encodeURIComponent%": encodeURIComponent,
      "%Error%": $Error,
      "%eval%": eval,
      // eslint-disable-line no-eval
      "%EvalError%": $EvalError,
      "%Float16Array%": typeof Float16Array === "undefined" ? undefined2 : Float16Array,
      "%Float32Array%": typeof Float32Array === "undefined" ? undefined2 : Float32Array,
      "%Float64Array%": typeof Float64Array === "undefined" ? undefined2 : Float64Array,
      "%FinalizationRegistry%": typeof FinalizationRegistry === "undefined" ? undefined2 : FinalizationRegistry,
      "%Function%": $Function,
      "%GeneratorFunction%": needsEval,
      "%Int8Array%": typeof Int8Array === "undefined" ? undefined2 : Int8Array,
      "%Int16Array%": typeof Int16Array === "undefined" ? undefined2 : Int16Array,
      "%Int32Array%": typeof Int32Array === "undefined" ? undefined2 : Int32Array,
      "%isFinite%": isFinite,
      "%isNaN%": isNaN,
      "%IteratorPrototype%": hasSymbols && getProto ? getProto(getProto([][Symbol.iterator]())) : undefined2,
      "%JSON%": typeof JSON === "object" ? JSON : undefined2,
      "%Map%": typeof Map === "undefined" ? undefined2 : Map,
      "%MapIteratorPrototype%": typeof Map === "undefined" || !hasSymbols || !getProto ? undefined2 : getProto((/* @__PURE__ */ new Map())[Symbol.iterator]()),
      "%Math%": Math,
      "%Number%": Number,
      "%Object%": $Object,
      "%Object.getOwnPropertyDescriptor%": $gOPD,
      "%parseFloat%": parseFloat,
      "%parseInt%": parseInt,
      "%Promise%": typeof Promise === "undefined" ? undefined2 : Promise,
      "%Proxy%": typeof Proxy === "undefined" ? undefined2 : Proxy,
      "%RangeError%": $RangeError,
      "%ReferenceError%": $ReferenceError,
      "%Reflect%": typeof Reflect === "undefined" ? undefined2 : Reflect,
      "%RegExp%": RegExp,
      "%Set%": typeof Set === "undefined" ? undefined2 : Set,
      "%SetIteratorPrototype%": typeof Set === "undefined" || !hasSymbols || !getProto ? undefined2 : getProto((/* @__PURE__ */ new Set())[Symbol.iterator]()),
      "%SharedArrayBuffer%": typeof SharedArrayBuffer === "undefined" ? undefined2 : SharedArrayBuffer,
      "%String%": String,
      "%StringIteratorPrototype%": hasSymbols && getProto ? getProto(""[Symbol.iterator]()) : undefined2,
      "%Symbol%": hasSymbols ? Symbol : undefined2,
      "%SyntaxError%": $SyntaxError,
      "%ThrowTypeError%": ThrowTypeError,
      "%TypedArray%": TypedArray,
      "%TypeError%": $TypeError,
      "%Uint8Array%": typeof Uint8Array === "undefined" ? undefined2 : Uint8Array,
      "%Uint8ClampedArray%": typeof Uint8ClampedArray === "undefined" ? undefined2 : Uint8ClampedArray,
      "%Uint16Array%": typeof Uint16Array === "undefined" ? undefined2 : Uint16Array,
      "%Uint32Array%": typeof Uint32Array === "undefined" ? undefined2 : Uint32Array,
      "%URIError%": $URIError,
      "%WeakMap%": typeof WeakMap === "undefined" ? undefined2 : WeakMap,
      "%WeakRef%": typeof WeakRef === "undefined" ? undefined2 : WeakRef,
      "%WeakSet%": typeof WeakSet === "undefined" ? undefined2 : WeakSet,
      "%Function.prototype.call%": $call,
      "%Function.prototype.apply%": $apply,
      "%Object.defineProperty%": $defineProperty,
      "%Object.getPrototypeOf%": $ObjectGPO,
      "%Math.abs%": abs,
      "%Math.floor%": floor,
      "%Math.max%": max,
      "%Math.min%": min,
      "%Math.pow%": pow,
      "%Math.round%": round,
      "%Math.sign%": sign,
      "%Reflect.getPrototypeOf%": $ReflectGPO
    };
    if (getProto) {
      try {
        null.error;
      } catch (e) {
        errorProto = getProto(getProto(e));
        INTRINSICS["%Error.prototype%"] = errorProto;
      }
    }
    var errorProto;
    var doEval = function doEval2(name) {
      var value;
      if (name === "%AsyncFunction%") {
        value = getEvalledConstructor("async function () {}");
      } else if (name === "%GeneratorFunction%") {
        value = getEvalledConstructor("function* () {}");
      } else if (name === "%AsyncGeneratorFunction%") {
        value = getEvalledConstructor("async function* () {}");
      } else if (name === "%AsyncGenerator%") {
        var fn = doEval2("%AsyncGeneratorFunction%");
        if (fn) {
          value = fn.prototype;
        }
      } else if (name === "%AsyncIteratorPrototype%") {
        var gen = doEval2("%AsyncGenerator%");
        if (gen && getProto) {
          value = getProto(gen.prototype);
        }
      }
      INTRINSICS[name] = value;
      return value;
    };
    var LEGACY_ALIASES = {
      __proto__: null,
      "%ArrayBufferPrototype%": ["ArrayBuffer", "prototype"],
      "%ArrayPrototype%": ["Array", "prototype"],
      "%ArrayProto_entries%": ["Array", "prototype", "entries"],
      "%ArrayProto_forEach%": ["Array", "prototype", "forEach"],
      "%ArrayProto_keys%": ["Array", "prototype", "keys"],
      "%ArrayProto_values%": ["Array", "prototype", "values"],
      "%AsyncFunctionPrototype%": ["AsyncFunction", "prototype"],
      "%AsyncGenerator%": ["AsyncGeneratorFunction", "prototype"],
      "%AsyncGeneratorPrototype%": ["AsyncGeneratorFunction", "prototype", "prototype"],
      "%BooleanPrototype%": ["Boolean", "prototype"],
      "%DataViewPrototype%": ["DataView", "prototype"],
      "%DatePrototype%": ["Date", "prototype"],
      "%ErrorPrototype%": ["Error", "prototype"],
      "%EvalErrorPrototype%": ["EvalError", "prototype"],
      "%Float32ArrayPrototype%": ["Float32Array", "prototype"],
      "%Float64ArrayPrototype%": ["Float64Array", "prototype"],
      "%FunctionPrototype%": ["Function", "prototype"],
      "%Generator%": ["GeneratorFunction", "prototype"],
      "%GeneratorPrototype%": ["GeneratorFunction", "prototype", "prototype"],
      "%Int8ArrayPrototype%": ["Int8Array", "prototype"],
      "%Int16ArrayPrototype%": ["Int16Array", "prototype"],
      "%Int32ArrayPrototype%": ["Int32Array", "prototype"],
      "%JSONParse%": ["JSON", "parse"],
      "%JSONStringify%": ["JSON", "stringify"],
      "%MapPrototype%": ["Map", "prototype"],
      "%NumberPrototype%": ["Number", "prototype"],
      "%ObjectPrototype%": ["Object", "prototype"],
      "%ObjProto_toString%": ["Object", "prototype", "toString"],
      "%ObjProto_valueOf%": ["Object", "prototype", "valueOf"],
      "%PromisePrototype%": ["Promise", "prototype"],
      "%PromiseProto_then%": ["Promise", "prototype", "then"],
      "%Promise_all%": ["Promise", "all"],
      "%Promise_reject%": ["Promise", "reject"],
      "%Promise_resolve%": ["Promise", "resolve"],
      "%RangeErrorPrototype%": ["RangeError", "prototype"],
      "%ReferenceErrorPrototype%": ["ReferenceError", "prototype"],
      "%RegExpPrototype%": ["RegExp", "prototype"],
      "%SetPrototype%": ["Set", "prototype"],
      "%SharedArrayBufferPrototype%": ["SharedArrayBuffer", "prototype"],
      "%StringPrototype%": ["String", "prototype"],
      "%SymbolPrototype%": ["Symbol", "prototype"],
      "%SyntaxErrorPrototype%": ["SyntaxError", "prototype"],
      "%TypedArrayPrototype%": ["TypedArray", "prototype"],
      "%TypeErrorPrototype%": ["TypeError", "prototype"],
      "%Uint8ArrayPrototype%": ["Uint8Array", "prototype"],
      "%Uint8ClampedArrayPrototype%": ["Uint8ClampedArray", "prototype"],
      "%Uint16ArrayPrototype%": ["Uint16Array", "prototype"],
      "%Uint32ArrayPrototype%": ["Uint32Array", "prototype"],
      "%URIErrorPrototype%": ["URIError", "prototype"],
      "%WeakMapPrototype%": ["WeakMap", "prototype"],
      "%WeakSetPrototype%": ["WeakSet", "prototype"]
    };
    var bind = require_function_bind();
    var hasOwn = require_hasown();
    var $concat = bind.call($call, Array.prototype.concat);
    var $spliceApply = bind.call($apply, Array.prototype.splice);
    var $replace = bind.call($call, String.prototype.replace);
    var $strSlice = bind.call($call, String.prototype.slice);
    var $exec = bind.call($call, RegExp.prototype.exec);
    var rePropName = /[^%.[\]]+|\[(?:(-?\d+(?:\.\d+)?)|(["'])((?:(?!\2)[^\\]|\\.)*?)\2)\]|(?=(?:\.|\[\])(?:\.|\[\]|%$))/g;
    var reEscapeChar = /\\(\\)?/g;
    var stringToPath = function stringToPath2(string) {
      var first = $strSlice(string, 0, 1);
      var last = $strSlice(string, -1);
      if (first === "%" && last !== "%") {
        throw new $SyntaxError("invalid intrinsic syntax, expected closing `%`");
      } else if (last === "%" && first !== "%") {
        throw new $SyntaxError("invalid intrinsic syntax, expected opening `%`");
      }
      var result = [];
      $replace(string, rePropName, function(match, number, quote, subString) {
        result[result.length] = quote ? $replace(subString, reEscapeChar, "$1") : number || match;
      });
      return result;
    };
    var getBaseIntrinsic = function getBaseIntrinsic2(name, allowMissing) {
      var intrinsicName = name;
      var alias;
      if (hasOwn(LEGACY_ALIASES, intrinsicName)) {
        alias = LEGACY_ALIASES[intrinsicName];
        intrinsicName = "%" + alias[0] + "%";
      }
      if (hasOwn(INTRINSICS, intrinsicName)) {
        var value = INTRINSICS[intrinsicName];
        if (value === needsEval) {
          value = doEval(intrinsicName);
        }
        if (typeof value === "undefined" && !allowMissing) {
          throw new $TypeError("intrinsic " + name + " exists, but is not available. Please file an issue!");
        }
        return {
          alias,
          name: intrinsicName,
          value
        };
      }
      throw new $SyntaxError("intrinsic " + name + " does not exist!");
    };
    module2.exports = function GetIntrinsic(name, allowMissing) {
      if (typeof name !== "string" || name.length === 0) {
        throw new $TypeError("intrinsic name must be a non-empty string");
      }
      if (arguments.length > 1 && typeof allowMissing !== "boolean") {
        throw new $TypeError('"allowMissing" argument must be a boolean');
      }
      if ($exec(/^%?[^%]*%?$/, name) === null) {
        throw new $SyntaxError("`%` may not be present anywhere but at the beginning and end of the intrinsic name");
      }
      var parts = stringToPath(name);
      var intrinsicBaseName = parts.length > 0 ? parts[0] : "";
      var intrinsic = getBaseIntrinsic("%" + intrinsicBaseName + "%", allowMissing);
      var intrinsicRealName = intrinsic.name;
      var value = intrinsic.value;
      var skipFurtherCaching = false;
      var alias = intrinsic.alias;
      if (alias) {
        intrinsicBaseName = alias[0];
        $spliceApply(parts, $concat([0, 1], alias));
      }
      for (var i = 1, isOwn = true; i < parts.length; i += 1) {
        var part = parts[i];
        var first = $strSlice(part, 0, 1);
        var last = $strSlice(part, -1);
        if ((first === '"' || first === "'" || first === "`" || (last === '"' || last === "'" || last === "`")) && first !== last) {
          throw new $SyntaxError("property names with quotes must have matching quotes");
        }
        if (part === "constructor" || !isOwn) {
          skipFurtherCaching = true;
        }
        intrinsicBaseName += "." + part;
        intrinsicRealName = "%" + intrinsicBaseName + "%";
        if (hasOwn(INTRINSICS, intrinsicRealName)) {
          value = INTRINSICS[intrinsicRealName];
        } else if (value != null) {
          if (!(part in value)) {
            if (!allowMissing) {
              throw new $TypeError("base intrinsic for " + name + " exists, but the property is not available.");
            }
            return void undefined2;
          }
          if ($gOPD && i + 1 >= parts.length) {
            var desc = $gOPD(value, part);
            isOwn = !!desc;
            if (isOwn && "get" in desc && !("originalValue" in desc.get)) {
              value = desc.get;
            } else {
              value = value[part];
            }
          } else {
            isOwn = hasOwn(value, part);
            value = value[part];
          }
          if (isOwn && !skipFurtherCaching) {
            INTRINSICS[intrinsicRealName] = value;
          }
        }
      }
      return value;
    };
  }
});

// ../zhifa/node_modules/has-tostringtag/shams.js
var require_shams2 = __commonJS({
  "../zhifa/node_modules/has-tostringtag/shams.js"(exports2, module2) {
    "use strict";
    var hasSymbols = require_shams();
    module2.exports = function hasToStringTagShams() {
      return hasSymbols() && !!Symbol.toStringTag;
    };
  }
});

// ../zhifa/node_modules/es-set-tostringtag/index.js
var require_es_set_tostringtag = __commonJS({
  "../zhifa/node_modules/es-set-tostringtag/index.js"(exports2, module2) {
    "use strict";
    var GetIntrinsic = require_get_intrinsic();
    var $defineProperty = GetIntrinsic("%Object.defineProperty%", true);
    var hasToStringTag = require_shams2()();
    var hasOwn = require_hasown();
    var $TypeError = require_type();
    var toStringTag = hasToStringTag ? Symbol.toStringTag : null;
    module2.exports = function setToStringTag(object, value) {
      var overrideIfSet = arguments.length > 2 && !!arguments[2] && arguments[2].force;
      var nonConfigurable = arguments.length > 2 && !!arguments[2] && arguments[2].nonConfigurable;
      if (typeof overrideIfSet !== "undefined" && typeof overrideIfSet !== "boolean" || typeof nonConfigurable !== "undefined" && typeof nonConfigurable !== "boolean") {
        throw new $TypeError("if provided, the `overrideIfSet` and `nonConfigurable` options must be booleans");
      }
      if (toStringTag && (overrideIfSet || !hasOwn(object, toStringTag))) {
        if ($defineProperty) {
          $defineProperty(object, toStringTag, {
            configurable: !nonConfigurable,
            enumerable: false,
            value,
            writable: false
          });
        } else {
          object[toStringTag] = value;
        }
      }
    };
  }
});

// ../zhifa/node_modules/form-data/lib/populate.js
var require_populate = __commonJS({
  "../zhifa/node_modules/form-data/lib/populate.js"(exports2, module2) {
    "use strict";
    module2.exports = function(dst, src) {
      Object.keys(src).forEach(function(prop) {
        dst[prop] = dst[prop] || src[prop];
      });
      return dst;
    };
  }
});

// ../zhifa/node_modules/form-data/lib/form_data.js
var require_form_data = __commonJS({
  "../zhifa/node_modules/form-data/lib/form_data.js"(exports2, module2) {
    "use strict";
    var CombinedStream = require_combined_stream();
    var util = require("util");
    var path = require("path");
    var http = require("http");
    var https = require("https");
    var parseUrl = require("url").parse;
    var fs = require("fs");
    var Stream = require("stream").Stream;
    var crypto = require("crypto");
    var mime = require_mime_types();
    var asynckit = require_asynckit();
    var setToStringTag = require_es_set_tostringtag();
    var hasOwn = require_hasown();
    var populate = require_populate();
    function FormData2(options) {
      if (!(this instanceof FormData2)) {
        return new FormData2(options);
      }
      this._overheadLength = 0;
      this._valueLength = 0;
      this._valuesToMeasure = [];
      CombinedStream.call(this);
      options = options || {};
      for (var option in options) {
        this[option] = options[option];
      }
    }
    util.inherits(FormData2, CombinedStream);
    FormData2.LINE_BREAK = "\r\n";
    FormData2.DEFAULT_CONTENT_TYPE = "application/octet-stream";
    FormData2.prototype.append = function(field, value, options) {
      options = options || {};
      if (typeof options === "string") {
        options = { filename: options };
      }
      var append = CombinedStream.prototype.append.bind(this);
      if (typeof value === "number" || value == null) {
        value = String(value);
      }
      if (Array.isArray(value)) {
        this._error(new Error("Arrays are not supported."));
        return;
      }
      var header = this._multiPartHeader(field, value, options);
      var footer = this._multiPartFooter();
      append(header);
      append(value);
      append(footer);
      this._trackLength(header, value, options);
    };
    FormData2.prototype._trackLength = function(header, value, options) {
      var valueLength = 0;
      if (options.knownLength != null) {
        valueLength += Number(options.knownLength);
      } else if (Buffer.isBuffer(value)) {
        valueLength = value.length;
      } else if (typeof value === "string") {
        valueLength = Buffer.byteLength(value);
      }
      this._valueLength += valueLength;
      this._overheadLength += Buffer.byteLength(header) + FormData2.LINE_BREAK.length;
      if (!value || !value.path && !(value.readable && hasOwn(value, "httpVersion")) && !(value instanceof Stream)) {
        return;
      }
      if (!options.knownLength) {
        this._valuesToMeasure.push(value);
      }
    };
    FormData2.prototype._lengthRetriever = function(value, callback) {
      if (hasOwn(value, "fd")) {
        if (value.end != void 0 && value.end != Infinity && value.start != void 0) {
          callback(null, value.end + 1 - (value.start ? value.start : 0));
        } else {
          fs.stat(value.path, function(err, stat) {
            if (err) {
              callback(err);
              return;
            }
            var fileSize = stat.size - (value.start ? value.start : 0);
            callback(null, fileSize);
          });
        }
      } else if (hasOwn(value, "httpVersion")) {
        callback(null, Number(value.headers["content-length"]));
      } else if (hasOwn(value, "httpModule")) {
        value.on("response", function(response) {
          value.pause();
          callback(null, Number(response.headers["content-length"]));
        });
        value.resume();
      } else {
        callback("Unknown stream");
      }
    };
    FormData2.prototype._multiPartHeader = function(field, value, options) {
      if (typeof options.header === "string") {
        return options.header;
      }
      var contentDisposition = this._getContentDisposition(value, options);
      var contentType = this._getContentType(value, options);
      var contents = "";
      var headers = {
        // add custom disposition as third element or keep it two elements if not
        "Content-Disposition": ["form-data", 'name="' + field + '"'].concat(contentDisposition || []),
        // if no content type. allow it to be empty array
        "Content-Type": [].concat(contentType || [])
      };
      if (typeof options.header === "object") {
        populate(headers, options.header);
      }
      var header;
      for (var prop in headers) {
        if (hasOwn(headers, prop)) {
          header = headers[prop];
          if (header == null) {
            continue;
          }
          if (!Array.isArray(header)) {
            header = [header];
          }
          if (header.length) {
            contents += prop + ": " + header.join("; ") + FormData2.LINE_BREAK;
          }
        }
      }
      return "--" + this.getBoundary() + FormData2.LINE_BREAK + contents + FormData2.LINE_BREAK;
    };
    FormData2.prototype._getContentDisposition = function(value, options) {
      var filename;
      if (typeof options.filepath === "string") {
        filename = path.normalize(options.filepath).replace(/\\/g, "/");
      } else if (options.filename || value && (value.name || value.path)) {
        filename = path.basename(options.filename || value && (value.name || value.path));
      } else if (value && value.readable && hasOwn(value, "httpVersion")) {
        filename = path.basename(value.client._httpMessage.path || "");
      }
      if (filename) {
        return 'filename="' + filename + '"';
      }
    };
    FormData2.prototype._getContentType = function(value, options) {
      var contentType = options.contentType;
      if (!contentType && value && value.name) {
        contentType = mime.lookup(value.name);
      }
      if (!contentType && value && value.path) {
        contentType = mime.lookup(value.path);
      }
      if (!contentType && value && value.readable && hasOwn(value, "httpVersion")) {
        contentType = value.headers["content-type"];
      }
      if (!contentType && (options.filepath || options.filename)) {
        contentType = mime.lookup(options.filepath || options.filename);
      }
      if (!contentType && value && typeof value === "object") {
        contentType = FormData2.DEFAULT_CONTENT_TYPE;
      }
      return contentType;
    };
    FormData2.prototype._multiPartFooter = function() {
      return function(next) {
        var footer = FormData2.LINE_BREAK;
        var lastPart = this._streams.length === 0;
        if (lastPart) {
          footer += this._lastBoundary();
        }
        next(footer);
      }.bind(this);
    };
    FormData2.prototype._lastBoundary = function() {
      return "--" + this.getBoundary() + "--" + FormData2.LINE_BREAK;
    };
    FormData2.prototype.getHeaders = function(userHeaders) {
      var header;
      var formHeaders = {
        "content-type": "multipart/form-data; boundary=" + this.getBoundary()
      };
      for (header in userHeaders) {
        if (hasOwn(userHeaders, header)) {
          formHeaders[header.toLowerCase()] = userHeaders[header];
        }
      }
      return formHeaders;
    };
    FormData2.prototype.setBoundary = function(boundary) {
      if (typeof boundary !== "string") {
        throw new TypeError("FormData boundary must be a string");
      }
      this._boundary = boundary;
    };
    FormData2.prototype.getBoundary = function() {
      if (!this._boundary) {
        this._generateBoundary();
      }
      return this._boundary;
    };
    FormData2.prototype.getBuffer = function() {
      var dataBuffer = new Buffer.alloc(0);
      var boundary = this.getBoundary();
      for (var i = 0, len = this._streams.length; i < len; i++) {
        if (typeof this._streams[i] !== "function") {
          if (Buffer.isBuffer(this._streams[i])) {
            dataBuffer = Buffer.concat([dataBuffer, this._streams[i]]);
          } else {
            dataBuffer = Buffer.concat([dataBuffer, Buffer.from(this._streams[i])]);
          }
          if (typeof this._streams[i] !== "string" || this._streams[i].substring(2, boundary.length + 2) !== boundary) {
            dataBuffer = Buffer.concat([dataBuffer, Buffer.from(FormData2.LINE_BREAK)]);
          }
        }
      }
      return Buffer.concat([dataBuffer, Buffer.from(this._lastBoundary())]);
    };
    FormData2.prototype._generateBoundary = function() {
      this._boundary = "--------------------------" + crypto.randomBytes(12).toString("hex");
    };
    FormData2.prototype.getLengthSync = function() {
      var knownLength = this._overheadLength + this._valueLength;
      if (this._streams.length) {
        knownLength += this._lastBoundary().length;
      }
      if (!this.hasKnownLength()) {
        this._error(new Error("Cannot calculate proper length in synchronous way."));
      }
      return knownLength;
    };
    FormData2.prototype.hasKnownLength = function() {
      var hasKnownLength = true;
      if (this._valuesToMeasure.length) {
        hasKnownLength = false;
      }
      return hasKnownLength;
    };
    FormData2.prototype.getLength = function(cb) {
      var knownLength = this._overheadLength + this._valueLength;
      if (this._streams.length) {
        knownLength += this._lastBoundary().length;
      }
      if (!this._valuesToMeasure.length) {
        process.nextTick(cb.bind(this, null, knownLength));
        return;
      }
      asynckit.parallel(this._valuesToMeasure, this._lengthRetriever, function(err, values) {
        if (err) {
          cb(err);
          return;
        }
        values.forEach(function(length) {
          knownLength += length;
        });
        cb(null, knownLength);
      });
    };
    FormData2.prototype.submit = function(params, cb) {
      var request;
      var options;
      var defaults = { method: "post" };
      if (typeof params === "string") {
        params = parseUrl(params);
        options = populate({
          port: params.port,
          path: params.pathname,
          host: params.hostname,
          protocol: params.protocol
        }, defaults);
      } else {
        options = populate(params, defaults);
        if (!options.port) {
          options.port = options.protocol === "https:" ? 443 : 80;
        }
      }
      options.headers = this.getHeaders(params.headers);
      if (options.protocol === "https:") {
        request = https.request(options);
      } else {
        request = http.request(options);
      }
      this.getLength(function(err, length) {
        if (err && err !== "Unknown stream") {
          this._error(err);
          return;
        }
        if (length) {
          request.setHeader("Content-Length", length);
        }
        this.pipe(request);
        if (cb) {
          var onResponse;
          var callback = function(error, responce) {
            request.removeListener("error", callback);
            request.removeListener("response", onResponse);
            return cb.call(this, error, responce);
          };
          onResponse = callback.bind(this, null);
          request.on("error", callback);
          request.on("response", onResponse);
        }
      }.bind(this));
      return request;
    };
    FormData2.prototype._error = function(err) {
      if (!this.error) {
        this.error = err;
        this.pause();
        this.emit("error", err);
      }
    };
    FormData2.prototype.toString = function() {
      return "[object FormData]";
    };
    setToStringTag(FormData2.prototype, "FormData");
    module2.exports = FormData2;
  }
});

// ../zhifa/node_modules/proxy-from-env/index.js
var require_proxy_from_env = __commonJS({
  "../zhifa/node_modules/proxy-from-env/index.js"(exports2) {
    "use strict";
    var parseUrl = require("url").parse;
    var DEFAULT_PORTS = {
      ftp: 21,
      gopher: 70,
      http: 80,
      https: 443,
      ws: 80,
      wss: 443
    };
    var stringEndsWith = String.prototype.endsWith || function(s) {
      return s.length <= this.length && this.indexOf(s, this.length - s.length) !== -1;
    };
    function getProxyForUrl(url) {
      var parsedUrl = typeof url === "string" ? parseUrl(url) : url || {};
      var proto = parsedUrl.protocol;
      var hostname = parsedUrl.host;
      var port = parsedUrl.port;
      if (typeof hostname !== "string" || !hostname || typeof proto !== "string") {
        return "";
      }
      proto = proto.split(":", 1)[0];
      hostname = hostname.replace(/:\d*$/, "");
      port = parseInt(port) || DEFAULT_PORTS[proto] || 0;
      if (!shouldProxy(hostname, port)) {
        return "";
      }
      var proxy = getEnv("npm_config_" + proto + "_proxy") || getEnv(proto + "_proxy") || getEnv("npm_config_proxy") || getEnv("all_proxy");
      if (proxy && proxy.indexOf("://") === -1) {
        proxy = proto + "://" + proxy;
      }
      return proxy;
    }
    function shouldProxy(hostname, port) {
      var NO_PROXY = (getEnv("npm_config_no_proxy") || getEnv("no_proxy")).toLowerCase();
      if (!NO_PROXY) {
        return true;
      }
      if (NO_PROXY === "*") {
        return false;
      }
      return NO_PROXY.split(/[,\s]/).every(function(proxy) {
        if (!proxy) {
          return true;
        }
        var parsedProxy = proxy.match(/^(.+):(\d+)$/);
        var parsedProxyHostname = parsedProxy ? parsedProxy[1] : proxy;
        var parsedProxyPort = parsedProxy ? parseInt(parsedProxy[2]) : 0;
        if (parsedProxyPort && parsedProxyPort !== port) {
          return true;
        }
        if (!/^[.*]/.test(parsedProxyHostname)) {
          return hostname !== parsedProxyHostname;
        }
        if (parsedProxyHostname.charAt(0) === "*") {
          parsedProxyHostname = parsedProxyHostname.slice(1);
        }
        return !stringEndsWith.call(hostname, parsedProxyHostname);
      });
    }
    function getEnv(key) {
      return process.env[key.toLowerCase()] || process.env[key.toUpperCase()] || "";
    }
    exports2.getProxyForUrl = getProxyForUrl;
  }
});

// ../zhifa/node_modules/ms/index.js
var require_ms = __commonJS({
  "../zhifa/node_modules/ms/index.js"(exports2, module2) {
    var s = 1e3;
    var m = s * 60;
    var h = m * 60;
    var d = h * 24;
    var w = d * 7;
    var y = d * 365.25;
    module2.exports = function(val, options) {
      options = options || {};
      var type = typeof val;
      if (type === "string" && val.length > 0) {
        return parse(val);
      } else if (type === "number" && isFinite(val)) {
        return options.long ? fmtLong(val) : fmtShort(val);
      }
      throw new Error(
        "val is not a non-empty string or a valid number. val=" + JSON.stringify(val)
      );
    };
    function parse(str) {
      str = String(str);
      if (str.length > 100) {
        return;
      }
      var match = /^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$/i.exec(
        str
      );
      if (!match) {
        return;
      }
      var n = parseFloat(match[1]);
      var type = (match[2] || "ms").toLowerCase();
      switch (type) {
        case "years":
        case "year":
        case "yrs":
        case "yr":
        case "y":
          return n * y;
        case "weeks":
        case "week":
        case "w":
          return n * w;
        case "days":
        case "day":
        case "d":
          return n * d;
        case "hours":
        case "hour":
        case "hrs":
        case "hr":
        case "h":
          return n * h;
        case "minutes":
        case "minute":
        case "mins":
        case "min":
        case "m":
          return n * m;
        case "seconds":
        case "second":
        case "secs":
        case "sec":
        case "s":
          return n * s;
        case "milliseconds":
        case "millisecond":
        case "msecs":
        case "msec":
        case "ms":
          return n;
        default:
          return void 0;
      }
    }
    function fmtShort(ms) {
      var msAbs = Math.abs(ms);
      if (msAbs >= d) {
        return Math.round(ms / d) + "d";
      }
      if (msAbs >= h) {
        return Math.round(ms / h) + "h";
      }
      if (msAbs >= m) {
        return Math.round(ms / m) + "m";
      }
      if (msAbs >= s) {
        return Math.round(ms / s) + "s";
      }
      return ms + "ms";
    }
    function fmtLong(ms) {
      var msAbs = Math.abs(ms);
      if (msAbs >= d) {
        return plural(ms, msAbs, d, "day");
      }
      if (msAbs >= h) {
        return plural(ms, msAbs, h, "hour");
      }
      if (msAbs >= m) {
        return plural(ms, msAbs, m, "minute");
      }
      if (msAbs >= s) {
        return plural(ms, msAbs, s, "second");
      }
      return ms + " ms";
    }
    function plural(ms, msAbs, n, name) {
      var isPlural = msAbs >= n * 1.5;
      return Math.round(ms / n) + " " + name + (isPlural ? "s" : "");
    }
  }
});

// ../zhifa/node_modules/debug/src/common.js
var require_common = __commonJS({
  "../zhifa/node_modules/debug/src/common.js"(exports2, module2) {
    function setup(env) {
      createDebug.debug = createDebug;
      createDebug.default = createDebug;
      createDebug.coerce = coerce;
      createDebug.disable = disable;
      createDebug.enable = enable;
      createDebug.enabled = enabled;
      createDebug.humanize = require_ms();
      createDebug.destroy = destroy;
      Object.keys(env).forEach((key) => {
        createDebug[key] = env[key];
      });
      createDebug.names = [];
      createDebug.skips = [];
      createDebug.formatters = {};
      function selectColor(namespace) {
        let hash = 0;
        for (let i = 0; i < namespace.length; i++) {
          hash = (hash << 5) - hash + namespace.charCodeAt(i);
          hash |= 0;
        }
        return createDebug.colors[Math.abs(hash) % createDebug.colors.length];
      }
      createDebug.selectColor = selectColor;
      function createDebug(namespace) {
        let prevTime;
        let enableOverride = null;
        let namespacesCache;
        let enabledCache;
        function debug(...args) {
          if (!debug.enabled) {
            return;
          }
          const self2 = debug;
          const curr = Number(/* @__PURE__ */ new Date());
          const ms = curr - (prevTime || curr);
          self2.diff = ms;
          self2.prev = prevTime;
          self2.curr = curr;
          prevTime = curr;
          args[0] = createDebug.coerce(args[0]);
          if (typeof args[0] !== "string") {
            args.unshift("%O");
          }
          let index = 0;
          args[0] = args[0].replace(/%([a-zA-Z%])/g, (match, format) => {
            if (match === "%%") {
              return "%";
            }
            index++;
            const formatter = createDebug.formatters[format];
            if (typeof formatter === "function") {
              const val = args[index];
              match = formatter.call(self2, val);
              args.splice(index, 1);
              index--;
            }
            return match;
          });
          createDebug.formatArgs.call(self2, args);
          const logFn = self2.log || createDebug.log;
          logFn.apply(self2, args);
        }
        debug.namespace = namespace;
        debug.useColors = createDebug.useColors();
        debug.color = createDebug.selectColor(namespace);
        debug.extend = extend;
        debug.destroy = createDebug.destroy;
        Object.defineProperty(debug, "enabled", {
          enumerable: true,
          configurable: false,
          get: () => {
            if (enableOverride !== null) {
              return enableOverride;
            }
            if (namespacesCache !== createDebug.namespaces) {
              namespacesCache = createDebug.namespaces;
              enabledCache = createDebug.enabled(namespace);
            }
            return enabledCache;
          },
          set: (v) => {
            enableOverride = v;
          }
        });
        if (typeof createDebug.init === "function") {
          createDebug.init(debug);
        }
        return debug;
      }
      function extend(namespace, delimiter) {
        const newDebug = createDebug(this.namespace + (typeof delimiter === "undefined" ? ":" : delimiter) + namespace);
        newDebug.log = this.log;
        return newDebug;
      }
      function enable(namespaces) {
        createDebug.save(namespaces);
        createDebug.namespaces = namespaces;
        createDebug.names = [];
        createDebug.skips = [];
        const split = (typeof namespaces === "string" ? namespaces : "").trim().replace(/\s+/g, ",").split(",").filter(Boolean);
        for (const ns of split) {
          if (ns[0] === "-") {
            createDebug.skips.push(ns.slice(1));
          } else {
            createDebug.names.push(ns);
          }
        }
      }
      function matchesTemplate(search, template) {
        let searchIndex = 0;
        let templateIndex = 0;
        let starIndex = -1;
        let matchIndex = 0;
        while (searchIndex < search.length) {
          if (templateIndex < template.length && (template[templateIndex] === search[searchIndex] || template[templateIndex] === "*")) {
            if (template[templateIndex] === "*") {
              starIndex = templateIndex;
              matchIndex = searchIndex;
              templateIndex++;
            } else {
              searchIndex++;
              templateIndex++;
            }
          } else if (starIndex !== -1) {
            templateIndex = starIndex + 1;
            matchIndex++;
            searchIndex = matchIndex;
          } else {
            return false;
          }
        }
        while (templateIndex < template.length && template[templateIndex] === "*") {
          templateIndex++;
        }
        return templateIndex === template.length;
      }
      function disable() {
        const namespaces = [
          ...createDebug.names,
          ...createDebug.skips.map((namespace) => "-" + namespace)
        ].join(",");
        createDebug.enable("");
        return namespaces;
      }
      function enabled(name) {
        for (const skip of createDebug.skips) {
          if (matchesTemplate(name, skip)) {
            return false;
          }
        }
        for (const ns of createDebug.names) {
          if (matchesTemplate(name, ns)) {
            return true;
          }
        }
        return false;
      }
      function coerce(val) {
        if (val instanceof Error) {
          return val.stack || val.message;
        }
        return val;
      }
      function destroy() {
        console.warn("Instance method `debug.destroy()` is deprecated and no longer does anything. It will be removed in the next major version of `debug`.");
      }
      createDebug.enable(createDebug.load());
      return createDebug;
    }
    module2.exports = setup;
  }
});

// ../zhifa/node_modules/debug/src/browser.js
var require_browser = __commonJS({
  "../zhifa/node_modules/debug/src/browser.js"(exports2, module2) {
    exports2.formatArgs = formatArgs;
    exports2.save = save;
    exports2.load = load;
    exports2.useColors = useColors;
    exports2.storage = localstorage();
    exports2.destroy = /* @__PURE__ */ (() => {
      let warned = false;
      return () => {
        if (!warned) {
          warned = true;
          console.warn("Instance method `debug.destroy()` is deprecated and no longer does anything. It will be removed in the next major version of `debug`.");
        }
      };
    })();
    exports2.colors = [
      "#0000CC",
      "#0000FF",
      "#0033CC",
      "#0033FF",
      "#0066CC",
      "#0066FF",
      "#0099CC",
      "#0099FF",
      "#00CC00",
      "#00CC33",
      "#00CC66",
      "#00CC99",
      "#00CCCC",
      "#00CCFF",
      "#3300CC",
      "#3300FF",
      "#3333CC",
      "#3333FF",
      "#3366CC",
      "#3366FF",
      "#3399CC",
      "#3399FF",
      "#33CC00",
      "#33CC33",
      "#33CC66",
      "#33CC99",
      "#33CCCC",
      "#33CCFF",
      "#6600CC",
      "#6600FF",
      "#6633CC",
      "#6633FF",
      "#66CC00",
      "#66CC33",
      "#9900CC",
      "#9900FF",
      "#9933CC",
      "#9933FF",
      "#99CC00",
      "#99CC33",
      "#CC0000",
      "#CC0033",
      "#CC0066",
      "#CC0099",
      "#CC00CC",
      "#CC00FF",
      "#CC3300",
      "#CC3333",
      "#CC3366",
      "#CC3399",
      "#CC33CC",
      "#CC33FF",
      "#CC6600",
      "#CC6633",
      "#CC9900",
      "#CC9933",
      "#CCCC00",
      "#CCCC33",
      "#FF0000",
      "#FF0033",
      "#FF0066",
      "#FF0099",
      "#FF00CC",
      "#FF00FF",
      "#FF3300",
      "#FF3333",
      "#FF3366",
      "#FF3399",
      "#FF33CC",
      "#FF33FF",
      "#FF6600",
      "#FF6633",
      "#FF9900",
      "#FF9933",
      "#FFCC00",
      "#FFCC33"
    ];
    function useColors() {
      if (typeof window !== "undefined" && window.process && (window.process.type === "renderer" || window.process.__nwjs)) {
        return true;
      }
      if (typeof navigator !== "undefined" && navigator.userAgent && navigator.userAgent.toLowerCase().match(/(edge|trident)\/(\d+)/)) {
        return false;
      }
      let m;
      return typeof document !== "undefined" && document.documentElement && document.documentElement.style && document.documentElement.style.WebkitAppearance || // Is firebug? http://stackoverflow.com/a/398120/376773
      typeof window !== "undefined" && window.console && (window.console.firebug || window.console.exception && window.console.table) || // Is firefox >= v31?
      // https://developer.mozilla.org/en-US/docs/Tools/Web_Console#Styling_messages
      typeof navigator !== "undefined" && navigator.userAgent && (m = navigator.userAgent.toLowerCase().match(/firefox\/(\d+)/)) && parseInt(m[1], 10) >= 31 || // Double check webkit in userAgent just in case we are in a worker
      typeof navigator !== "undefined" && navigator.userAgent && navigator.userAgent.toLowerCase().match(/applewebkit\/(\d+)/);
    }
    function formatArgs(args) {
      args[0] = (this.useColors ? "%c" : "") + this.namespace + (this.useColors ? " %c" : " ") + args[0] + (this.useColors ? "%c " : " ") + "+" + module2.exports.humanize(this.diff);
      if (!this.useColors) {
        return;
      }
      const c = "color: " + this.color;
      args.splice(1, 0, c, "color: inherit");
      let index = 0;
      let lastC = 0;
      args[0].replace(/%[a-zA-Z%]/g, (match) => {
        if (match === "%%") {
          return;
        }
        index++;
        if (match === "%c") {
          lastC = index;
        }
      });
      args.splice(lastC, 0, c);
    }
    exports2.log = console.debug || console.log || (() => {
    });
    function save(namespaces) {
      try {
        if (namespaces) {
          exports2.storage.setItem("debug", namespaces);
        } else {
          exports2.storage.removeItem("debug");
        }
      } catch (error) {
      }
    }
    function load() {
      let r;
      try {
        r = exports2.storage.getItem("debug") || exports2.storage.getItem("DEBUG");
      } catch (error) {
      }
      if (!r && typeof process !== "undefined" && "env" in process) {
        r = process.env.DEBUG;
      }
      return r;
    }
    function localstorage() {
      try {
        return localStorage;
      } catch (error) {
      }
    }
    module2.exports = require_common()(exports2);
    var { formatters } = module2.exports;
    formatters.j = function(v) {
      try {
        return JSON.stringify(v);
      } catch (error) {
        return "[UnexpectedJSONParseError]: " + error.message;
      }
    };
  }
});

// ../zhifa/node_modules/has-flag/index.js
var require_has_flag = __commonJS({
  "../zhifa/node_modules/has-flag/index.js"(exports2, module2) {
    "use strict";
    module2.exports = (flag, argv = process.argv) => {
      const prefix = flag.startsWith("-") ? "" : flag.length === 1 ? "-" : "--";
      const position = argv.indexOf(prefix + flag);
      const terminatorPosition = argv.indexOf("--");
      return position !== -1 && (terminatorPosition === -1 || position < terminatorPosition);
    };
  }
});

// ../zhifa/node_modules/supports-color/index.js
var require_supports_color = __commonJS({
  "../zhifa/node_modules/supports-color/index.js"(exports2, module2) {
    "use strict";
    var os = require("os");
    var tty = require("tty");
    var hasFlag = require_has_flag();
    var { env } = process;
    var forceColor;
    if (hasFlag("no-color") || hasFlag("no-colors") || hasFlag("color=false") || hasFlag("color=never")) {
      forceColor = 0;
    } else if (hasFlag("color") || hasFlag("colors") || hasFlag("color=true") || hasFlag("color=always")) {
      forceColor = 1;
    }
    if ("FORCE_COLOR" in env) {
      if (env.FORCE_COLOR === "true") {
        forceColor = 1;
      } else if (env.FORCE_COLOR === "false") {
        forceColor = 0;
      } else {
        forceColor = env.FORCE_COLOR.length === 0 ? 1 : Math.min(parseInt(env.FORCE_COLOR, 10), 3);
      }
    }
    function translateLevel(level) {
      if (level === 0) {
        return false;
      }
      return {
        level,
        hasBasic: true,
        has256: level >= 2,
        has16m: level >= 3
      };
    }
    function supportsColor(haveStream, streamIsTTY) {
      if (forceColor === 0) {
        return 0;
      }
      if (hasFlag("color=16m") || hasFlag("color=full") || hasFlag("color=truecolor")) {
        return 3;
      }
      if (hasFlag("color=256")) {
        return 2;
      }
      if (haveStream && !streamIsTTY && forceColor === void 0) {
        return 0;
      }
      const min = forceColor || 0;
      if (env.TERM === "dumb") {
        return min;
      }
      if (process.platform === "win32") {
        const osRelease = os.release().split(".");
        if (Number(osRelease[0]) >= 10 && Number(osRelease[2]) >= 10586) {
          return Number(osRelease[2]) >= 14931 ? 3 : 2;
        }
        return 1;
      }
      if ("CI" in env) {
        if (["TRAVIS", "CIRCLECI", "APPVEYOR", "GITLAB_CI", "GITHUB_ACTIONS", "BUILDKITE"].some((sign) => sign in env) || env.CI_NAME === "codeship") {
          return 1;
        }
        return min;
      }
      if ("TEAMCITY_VERSION" in env) {
        return /^(9\.(0*[1-9]\d*)\.|\d{2,}\.)/.test(env.TEAMCITY_VERSION) ? 1 : 0;
      }
      if (env.COLORTERM === "truecolor") {
        return 3;
      }
      if ("TERM_PROGRAM" in env) {
        const version = parseInt((env.TERM_PROGRAM_VERSION || "").split(".")[0], 10);
        switch (env.TERM_PROGRAM) {
          case "iTerm.app":
            return version >= 3 ? 3 : 2;
          case "Apple_Terminal":
            return 2;
        }
      }
      if (/-256(color)?$/i.test(env.TERM)) {
        return 2;
      }
      if (/^screen|^xterm|^vt100|^vt220|^rxvt|color|ansi|cygwin|linux/i.test(env.TERM)) {
        return 1;
      }
      if ("COLORTERM" in env) {
        return 1;
      }
      return min;
    }
    function getSupportLevel(stream) {
      const level = supportsColor(stream, stream && stream.isTTY);
      return translateLevel(level);
    }
    module2.exports = {
      supportsColor: getSupportLevel,
      stdout: translateLevel(supportsColor(true, tty.isatty(1))),
      stderr: translateLevel(supportsColor(true, tty.isatty(2)))
    };
  }
});

// ../zhifa/node_modules/debug/src/node.js
var require_node = __commonJS({
  "../zhifa/node_modules/debug/src/node.js"(exports2, module2) {
    var tty = require("tty");
    var util = require("util");
    exports2.init = init;
    exports2.log = log;
    exports2.formatArgs = formatArgs;
    exports2.save = save;
    exports2.load = load;
    exports2.useColors = useColors;
    exports2.destroy = util.deprecate(
      () => {
      },
      "Instance method `debug.destroy()` is deprecated and no longer does anything. It will be removed in the next major version of `debug`."
    );
    exports2.colors = [6, 2, 3, 4, 5, 1];
    try {
      const supportsColor = require_supports_color();
      if (supportsColor && (supportsColor.stderr || supportsColor).level >= 2) {
        exports2.colors = [
          20,
          21,
          26,
          27,
          32,
          33,
          38,
          39,
          40,
          41,
          42,
          43,
          44,
          45,
          56,
          57,
          62,
          63,
          68,
          69,
          74,
          75,
          76,
          77,
          78,
          79,
          80,
          81,
          92,
          93,
          98,
          99,
          112,
          113,
          128,
          129,
          134,
          135,
          148,
          149,
          160,
          161,
          162,
          163,
          164,
          165,
          166,
          167,
          168,
          169,
          170,
          171,
          172,
          173,
          178,
          179,
          184,
          185,
          196,
          197,
          198,
          199,
          200,
          201,
          202,
          203,
          204,
          205,
          206,
          207,
          208,
          209,
          214,
          215,
          220,
          221
        ];
      }
    } catch (error) {
    }
    exports2.inspectOpts = Object.keys(process.env).filter((key) => {
      return /^debug_/i.test(key);
    }).reduce((obj, key) => {
      const prop = key.substring(6).toLowerCase().replace(/_([a-z])/g, (_, k) => {
        return k.toUpperCase();
      });
      let val = process.env[key];
      if (/^(yes|on|true|enabled)$/i.test(val)) {
        val = true;
      } else if (/^(no|off|false|disabled)$/i.test(val)) {
        val = false;
      } else if (val === "null") {
        val = null;
      } else {
        val = Number(val);
      }
      obj[prop] = val;
      return obj;
    }, {});
    function useColors() {
      return "colors" in exports2.inspectOpts ? Boolean(exports2.inspectOpts.colors) : tty.isatty(process.stderr.fd);
    }
    function formatArgs(args) {
      const { namespace: name, useColors: useColors2 } = this;
      if (useColors2) {
        const c = this.color;
        const colorCode = "\x1B[3" + (c < 8 ? c : "8;5;" + c);
        const prefix = `  ${colorCode};1m${name} \x1B[0m`;
        args[0] = prefix + args[0].split("\n").join("\n" + prefix);
        args.push(colorCode + "m+" + module2.exports.humanize(this.diff) + "\x1B[0m");
      } else {
        args[0] = getDate() + name + " " + args[0];
      }
    }
    function getDate() {
      if (exports2.inspectOpts.hideDate) {
        return "";
      }
      return (/* @__PURE__ */ new Date()).toISOString() + " ";
    }
    function log(...args) {
      return process.stderr.write(util.formatWithOptions(exports2.inspectOpts, ...args) + "\n");
    }
    function save(namespaces) {
      if (namespaces) {
        process.env.DEBUG = namespaces;
      } else {
        delete process.env.DEBUG;
      }
    }
    function load() {
      return process.env.DEBUG;
    }
    function init(debug) {
      debug.inspectOpts = {};
      const keys = Object.keys(exports2.inspectOpts);
      for (let i = 0; i < keys.length; i++) {
        debug.inspectOpts[keys[i]] = exports2.inspectOpts[keys[i]];
      }
    }
    module2.exports = require_common()(exports2);
    var { formatters } = module2.exports;
    formatters.o = function(v) {
      this.inspectOpts.colors = this.useColors;
      return util.inspect(v, this.inspectOpts).split("\n").map((str) => str.trim()).join(" ");
    };
    formatters.O = function(v) {
      this.inspectOpts.colors = this.useColors;
      return util.inspect(v, this.inspectOpts);
    };
  }
});

// ../zhifa/node_modules/debug/src/index.js
var require_src = __commonJS({
  "../zhifa/node_modules/debug/src/index.js"(exports2, module2) {
    if (typeof process === "undefined" || process.type === "renderer" || process.browser === true || process.__nwjs) {
      module2.exports = require_browser();
    } else {
      module2.exports = require_node();
    }
  }
});

// ../zhifa/node_modules/follow-redirects/debug.js
var require_debug = __commonJS({
  "../zhifa/node_modules/follow-redirects/debug.js"(exports2, module2) {
    var debug;
    module2.exports = function() {
      if (!debug) {
        try {
          debug = require_src()("follow-redirects");
        } catch (error) {
        }
        if (typeof debug !== "function") {
          debug = function() {
          };
        }
      }
      debug.apply(null, arguments);
    };
  }
});

// ../zhifa/node_modules/follow-redirects/index.js
var require_follow_redirects = __commonJS({
  "../zhifa/node_modules/follow-redirects/index.js"(exports2, module2) {
    var url = require("url");
    var URL2 = url.URL;
    var http = require("http");
    var https = require("https");
    var Writable = require("stream").Writable;
    var assert = require("assert");
    var debug = require_debug();
    (function detectUnsupportedEnvironment() {
      var looksLikeNode = typeof process !== "undefined";
      var looksLikeBrowser = typeof window !== "undefined" && typeof document !== "undefined";
      var looksLikeV8 = isFunction(Error.captureStackTrace);
      if (!looksLikeNode && (looksLikeBrowser || !looksLikeV8)) {
        console.warn("The follow-redirects package should be excluded from browser builds.");
      }
    })();
    var useNativeURL = false;
    try {
      assert(new URL2(""));
    } catch (error) {
      useNativeURL = error.code === "ERR_INVALID_URL";
    }
    var preservedUrlFields = [
      "auth",
      "host",
      "hostname",
      "href",
      "path",
      "pathname",
      "port",
      "protocol",
      "query",
      "search",
      "hash"
    ];
    var events = ["abort", "aborted", "connect", "error", "socket", "timeout"];
    var eventHandlers = /* @__PURE__ */ Object.create(null);
    events.forEach(function(event) {
      eventHandlers[event] = function(arg1, arg2, arg3) {
        this._redirectable.emit(event, arg1, arg2, arg3);
      };
    });
    var InvalidUrlError = createErrorType(
      "ERR_INVALID_URL",
      "Invalid URL",
      TypeError
    );
    var RedirectionError = createErrorType(
      "ERR_FR_REDIRECTION_FAILURE",
      "Redirected request failed"
    );
    var TooManyRedirectsError = createErrorType(
      "ERR_FR_TOO_MANY_REDIRECTS",
      "Maximum number of redirects exceeded",
      RedirectionError
    );
    var MaxBodyLengthExceededError = createErrorType(
      "ERR_FR_MAX_BODY_LENGTH_EXCEEDED",
      "Request body larger than maxBodyLength limit"
    );
    var WriteAfterEndError = createErrorType(
      "ERR_STREAM_WRITE_AFTER_END",
      "write after end"
    );
    var destroy = Writable.prototype.destroy || noop;
    function RedirectableRequest(options, responseCallback) {
      Writable.call(this);
      this._sanitizeOptions(options);
      this._options = options;
      this._ended = false;
      this._ending = false;
      this._redirectCount = 0;
      this._redirects = [];
      this._requestBodyLength = 0;
      this._requestBodyBuffers = [];
      if (responseCallback) {
        this.on("response", responseCallback);
      }
      var self2 = this;
      this._onNativeResponse = function(response) {
        try {
          self2._processResponse(response);
        } catch (cause) {
          self2.emit("error", cause instanceof RedirectionError ? cause : new RedirectionError({ cause }));
        }
      };
      this._performRequest();
    }
    RedirectableRequest.prototype = Object.create(Writable.prototype);
    RedirectableRequest.prototype.abort = function() {
      destroyRequest(this._currentRequest);
      this._currentRequest.abort();
      this.emit("abort");
    };
    RedirectableRequest.prototype.destroy = function(error) {
      destroyRequest(this._currentRequest, error);
      destroy.call(this, error);
      return this;
    };
    RedirectableRequest.prototype.write = function(data, encoding, callback) {
      if (this._ending) {
        throw new WriteAfterEndError();
      }
      if (!isString(data) && !isBuffer(data)) {
        throw new TypeError("data should be a string, Buffer or Uint8Array");
      }
      if (isFunction(encoding)) {
        callback = encoding;
        encoding = null;
      }
      if (data.length === 0) {
        if (callback) {
          callback();
        }
        return;
      }
      if (this._requestBodyLength + data.length <= this._options.maxBodyLength) {
        this._requestBodyLength += data.length;
        this._requestBodyBuffers.push({ data, encoding });
        this._currentRequest.write(data, encoding, callback);
      } else {
        this.emit("error", new MaxBodyLengthExceededError());
        this.abort();
      }
    };
    RedirectableRequest.prototype.end = function(data, encoding, callback) {
      if (isFunction(data)) {
        callback = data;
        data = encoding = null;
      } else if (isFunction(encoding)) {
        callback = encoding;
        encoding = null;
      }
      if (!data) {
        this._ended = this._ending = true;
        this._currentRequest.end(null, null, callback);
      } else {
        var self2 = this;
        var currentRequest = this._currentRequest;
        this.write(data, encoding, function() {
          self2._ended = true;
          currentRequest.end(null, null, callback);
        });
        this._ending = true;
      }
    };
    RedirectableRequest.prototype.setHeader = function(name, value) {
      this._options.headers[name] = value;
      this._currentRequest.setHeader(name, value);
    };
    RedirectableRequest.prototype.removeHeader = function(name) {
      delete this._options.headers[name];
      this._currentRequest.removeHeader(name);
    };
    RedirectableRequest.prototype.setTimeout = function(msecs, callback) {
      var self2 = this;
      function destroyOnTimeout(socket) {
        socket.setTimeout(msecs);
        socket.removeListener("timeout", socket.destroy);
        socket.addListener("timeout", socket.destroy);
      }
      function startTimer(socket) {
        if (self2._timeout) {
          clearTimeout(self2._timeout);
        }
        self2._timeout = setTimeout(function() {
          self2.emit("timeout");
          clearTimer();
        }, msecs);
        destroyOnTimeout(socket);
      }
      function clearTimer() {
        if (self2._timeout) {
          clearTimeout(self2._timeout);
          self2._timeout = null;
        }
        self2.removeListener("abort", clearTimer);
        self2.removeListener("error", clearTimer);
        self2.removeListener("response", clearTimer);
        self2.removeListener("close", clearTimer);
        if (callback) {
          self2.removeListener("timeout", callback);
        }
        if (!self2.socket) {
          self2._currentRequest.removeListener("socket", startTimer);
        }
      }
      if (callback) {
        this.on("timeout", callback);
      }
      if (this.socket) {
        startTimer(this.socket);
      } else {
        this._currentRequest.once("socket", startTimer);
      }
      this.on("socket", destroyOnTimeout);
      this.on("abort", clearTimer);
      this.on("error", clearTimer);
      this.on("response", clearTimer);
      this.on("close", clearTimer);
      return this;
    };
    [
      "flushHeaders",
      "getHeader",
      "setNoDelay",
      "setSocketKeepAlive"
    ].forEach(function(method) {
      RedirectableRequest.prototype[method] = function(a, b) {
        return this._currentRequest[method](a, b);
      };
    });
    ["aborted", "connection", "socket"].forEach(function(property) {
      Object.defineProperty(RedirectableRequest.prototype, property, {
        get: function() {
          return this._currentRequest[property];
        }
      });
    });
    RedirectableRequest.prototype._sanitizeOptions = function(options) {
      if (!options.headers) {
        options.headers = {};
      }
      if (options.host) {
        if (!options.hostname) {
          options.hostname = options.host;
        }
        delete options.host;
      }
      if (!options.pathname && options.path) {
        var searchPos = options.path.indexOf("?");
        if (searchPos < 0) {
          options.pathname = options.path;
        } else {
          options.pathname = options.path.substring(0, searchPos);
          options.search = options.path.substring(searchPos);
        }
      }
    };
    RedirectableRequest.prototype._performRequest = function() {
      var protocol = this._options.protocol;
      var nativeProtocol = this._options.nativeProtocols[protocol];
      if (!nativeProtocol) {
        throw new TypeError("Unsupported protocol " + protocol);
      }
      if (this._options.agents) {
        var scheme = protocol.slice(0, -1);
        this._options.agent = this._options.agents[scheme];
      }
      var request = this._currentRequest = nativeProtocol.request(this._options, this._onNativeResponse);
      request._redirectable = this;
      for (var event of events) {
        request.on(event, eventHandlers[event]);
      }
      this._currentUrl = /^\//.test(this._options.path) ? url.format(this._options) : (
        // When making a request to a proxy, […]
        // a client MUST send the target URI in absolute-form […].
        this._options.path
      );
      if (this._isRedirect) {
        var i = 0;
        var self2 = this;
        var buffers = this._requestBodyBuffers;
        (function writeNext(error) {
          if (request === self2._currentRequest) {
            if (error) {
              self2.emit("error", error);
            } else if (i < buffers.length) {
              var buffer = buffers[i++];
              if (!request.finished) {
                request.write(buffer.data, buffer.encoding, writeNext);
              }
            } else if (self2._ended) {
              request.end();
            }
          }
        })();
      }
    };
    RedirectableRequest.prototype._processResponse = function(response) {
      var statusCode = response.statusCode;
      if (this._options.trackRedirects) {
        this._redirects.push({
          url: this._currentUrl,
          headers: response.headers,
          statusCode
        });
      }
      var location = response.headers.location;
      if (!location || this._options.followRedirects === false || statusCode < 300 || statusCode >= 400) {
        response.responseUrl = this._currentUrl;
        response.redirects = this._redirects;
        this.emit("response", response);
        this._requestBodyBuffers = [];
        return;
      }
      destroyRequest(this._currentRequest);
      response.destroy();
      if (++this._redirectCount > this._options.maxRedirects) {
        throw new TooManyRedirectsError();
      }
      var requestHeaders;
      var beforeRedirect = this._options.beforeRedirect;
      if (beforeRedirect) {
        requestHeaders = Object.assign({
          // The Host header was set by nativeProtocol.request
          Host: response.req.getHeader("host")
        }, this._options.headers);
      }
      var method = this._options.method;
      if ((statusCode === 301 || statusCode === 302) && this._options.method === "POST" || // RFC7231§6.4.4: The 303 (See Other) status code indicates that
      // the server is redirecting the user agent to a different resource […]
      // A user agent can perform a retrieval request targeting that URI
      // (a GET or HEAD request if using HTTP) […]
      statusCode === 303 && !/^(?:GET|HEAD)$/.test(this._options.method)) {
        this._options.method = "GET";
        this._requestBodyBuffers = [];
        removeMatchingHeaders(/^content-/i, this._options.headers);
      }
      var currentHostHeader = removeMatchingHeaders(/^host$/i, this._options.headers);
      var currentUrlParts = parseUrl(this._currentUrl);
      var currentHost = currentHostHeader || currentUrlParts.host;
      var currentUrl = /^\w+:/.test(location) ? this._currentUrl : url.format(Object.assign(currentUrlParts, { host: currentHost }));
      var redirectUrl = resolveUrl(location, currentUrl);
      debug("redirecting to", redirectUrl.href);
      this._isRedirect = true;
      spreadUrlObject(redirectUrl, this._options);
      if (redirectUrl.protocol !== currentUrlParts.protocol && redirectUrl.protocol !== "https:" || redirectUrl.host !== currentHost && !isSubdomain(redirectUrl.host, currentHost)) {
        removeMatchingHeaders(/^(?:(?:proxy-)?authorization|cookie)$/i, this._options.headers);
      }
      if (isFunction(beforeRedirect)) {
        var responseDetails = {
          headers: response.headers,
          statusCode
        };
        var requestDetails = {
          url: currentUrl,
          method,
          headers: requestHeaders
        };
        beforeRedirect(this._options, responseDetails, requestDetails);
        this._sanitizeOptions(this._options);
      }
      this._performRequest();
    };
    function wrap(protocols) {
      var exports3 = {
        maxRedirects: 21,
        maxBodyLength: 10 * 1024 * 1024
      };
      var nativeProtocols = {};
      Object.keys(protocols).forEach(function(scheme) {
        var protocol = scheme + ":";
        var nativeProtocol = nativeProtocols[protocol] = protocols[scheme];
        var wrappedProtocol = exports3[scheme] = Object.create(nativeProtocol);
        function request(input, options, callback) {
          if (isURL(input)) {
            input = spreadUrlObject(input);
          } else if (isString(input)) {
            input = spreadUrlObject(parseUrl(input));
          } else {
            callback = options;
            options = validateUrl(input);
            input = { protocol };
          }
          if (isFunction(options)) {
            callback = options;
            options = null;
          }
          options = Object.assign({
            maxRedirects: exports3.maxRedirects,
            maxBodyLength: exports3.maxBodyLength
          }, input, options);
          options.nativeProtocols = nativeProtocols;
          if (!isString(options.host) && !isString(options.hostname)) {
            options.hostname = "::1";
          }
          assert.equal(options.protocol, protocol, "protocol mismatch");
          debug("options", options);
          return new RedirectableRequest(options, callback);
        }
        function get(input, options, callback) {
          var wrappedRequest = wrappedProtocol.request(input, options, callback);
          wrappedRequest.end();
          return wrappedRequest;
        }
        Object.defineProperties(wrappedProtocol, {
          request: { value: request, configurable: true, enumerable: true, writable: true },
          get: { value: get, configurable: true, enumerable: true, writable: true }
        });
      });
      return exports3;
    }
    function noop() {
    }
    function parseUrl(input) {
      var parsed;
      if (useNativeURL) {
        parsed = new URL2(input);
      } else {
        parsed = validateUrl(url.parse(input));
        if (!isString(parsed.protocol)) {
          throw new InvalidUrlError({ input });
        }
      }
      return parsed;
    }
    function resolveUrl(relative, base) {
      return useNativeURL ? new URL2(relative, base) : parseUrl(url.resolve(base, relative));
    }
    function validateUrl(input) {
      if (/^\[/.test(input.hostname) && !/^\[[:0-9a-f]+\]$/i.test(input.hostname)) {
        throw new InvalidUrlError({ input: input.href || input });
      }
      if (/^\[/.test(input.host) && !/^\[[:0-9a-f]+\](:\d+)?$/i.test(input.host)) {
        throw new InvalidUrlError({ input: input.href || input });
      }
      return input;
    }
    function spreadUrlObject(urlObject, target) {
      var spread = target || {};
      for (var key of preservedUrlFields) {
        spread[key] = urlObject[key];
      }
      if (spread.hostname.startsWith("[")) {
        spread.hostname = spread.hostname.slice(1, -1);
      }
      if (spread.port !== "") {
        spread.port = Number(spread.port);
      }
      spread.path = spread.search ? spread.pathname + spread.search : spread.pathname;
      return spread;
    }
    function removeMatchingHeaders(regex, headers) {
      var lastValue;
      for (var header in headers) {
        if (regex.test(header)) {
          lastValue = headers[header];
          delete headers[header];
        }
      }
      return lastValue === null || typeof lastValue === "undefined" ? void 0 : String(lastValue).trim();
    }
    function createErrorType(code, message, baseClass) {
      function CustomError(properties) {
        if (isFunction(Error.captureStackTrace)) {
          Error.captureStackTrace(this, this.constructor);
        }
        Object.assign(this, properties || {});
        this.code = code;
        this.message = this.cause ? message + ": " + this.cause.message : message;
      }
      CustomError.prototype = new (baseClass || Error)();
      Object.defineProperties(CustomError.prototype, {
        constructor: {
          value: CustomError,
          enumerable: false
        },
        name: {
          value: "Error [" + code + "]",
          enumerable: false
        }
      });
      return CustomError;
    }
    function destroyRequest(request, error) {
      for (var event of events) {
        request.removeListener(event, eventHandlers[event]);
      }
      request.on("error", noop);
      request.destroy(error);
    }
    function isSubdomain(subdomain, domain) {
      assert(isString(subdomain) && isString(domain));
      var dot = subdomain.length - domain.length - 1;
      return dot > 0 && subdomain[dot] === "." && subdomain.endsWith(domain);
    }
    function isString(value) {
      return typeof value === "string" || value instanceof String;
    }
    function isFunction(value) {
      return typeof value === "function";
    }
    function isBuffer(value) {
      return typeof value === "object" && "length" in value;
    }
    function isURL(value) {
      return URL2 && value instanceof URL2;
    }
    module2.exports = wrap({ http, https });
    module2.exports.wrap = wrap;
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/node_modules/axios/dist/node/axios.cjs
var require_axios = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/node_modules/axios/dist/node/axios.cjs"(exports2, module2) {
    "use strict";
    var FormData$1 = require_form_data();
    var crypto = require("crypto");
    var url = require("url");
    var proxyFromEnv = require_proxy_from_env();
    var http = require("http");
    var https = require("https");
    var http2 = require("http2");
    var util = require("util");
    var followRedirects = require_follow_redirects();
    var zlib = require("zlib");
    var stream = require("stream");
    var events = require("events");
    function _interopDefaultLegacy(e) {
      return e && typeof e === "object" && "default" in e ? e : { "default": e };
    }
    var FormData__default = /* @__PURE__ */ _interopDefaultLegacy(FormData$1);
    var crypto__default = /* @__PURE__ */ _interopDefaultLegacy(crypto);
    var url__default = /* @__PURE__ */ _interopDefaultLegacy(url);
    var proxyFromEnv__default = /* @__PURE__ */ _interopDefaultLegacy(proxyFromEnv);
    var http__default = /* @__PURE__ */ _interopDefaultLegacy(http);
    var https__default = /* @__PURE__ */ _interopDefaultLegacy(https);
    var http2__default = /* @__PURE__ */ _interopDefaultLegacy(http2);
    var util__default = /* @__PURE__ */ _interopDefaultLegacy(util);
    var followRedirects__default = /* @__PURE__ */ _interopDefaultLegacy(followRedirects);
    var zlib__default = /* @__PURE__ */ _interopDefaultLegacy(zlib);
    var stream__default = /* @__PURE__ */ _interopDefaultLegacy(stream);
    function bind(fn, thisArg) {
      return function wrap() {
        return fn.apply(thisArg, arguments);
      };
    }
    var { toString } = Object.prototype;
    var { getPrototypeOf } = Object;
    var { iterator, toStringTag } = Symbol;
    var kindOf = /* @__PURE__ */ ((cache) => (thing) => {
      const str = toString.call(thing);
      return cache[str] || (cache[str] = str.slice(8, -1).toLowerCase());
    })(/* @__PURE__ */ Object.create(null));
    var kindOfTest = (type) => {
      type = type.toLowerCase();
      return (thing) => kindOf(thing) === type;
    };
    var typeOfTest = (type) => (thing) => typeof thing === type;
    var { isArray } = Array;
    var isUndefined = typeOfTest("undefined");
    function isBuffer(val) {
      return val !== null && !isUndefined(val) && val.constructor !== null && !isUndefined(val.constructor) && isFunction$1(val.constructor.isBuffer) && val.constructor.isBuffer(val);
    }
    var isArrayBuffer = kindOfTest("ArrayBuffer");
    function isArrayBufferView(val) {
      let result;
      if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView) {
        result = ArrayBuffer.isView(val);
      } else {
        result = val && val.buffer && isArrayBuffer(val.buffer);
      }
      return result;
    }
    var isString = typeOfTest("string");
    var isFunction$1 = typeOfTest("function");
    var isNumber = typeOfTest("number");
    var isObject = (thing) => thing !== null && typeof thing === "object";
    var isBoolean = (thing) => thing === true || thing === false;
    var isPlainObject = (val) => {
      if (kindOf(val) !== "object") {
        return false;
      }
      const prototype2 = getPrototypeOf(val);
      return (prototype2 === null || prototype2 === Object.prototype || Object.getPrototypeOf(prototype2) === null) && !(toStringTag in val) && !(iterator in val);
    };
    var isEmptyObject = (val) => {
      if (!isObject(val) || isBuffer(val)) {
        return false;
      }
      try {
        return Object.keys(val).length === 0 && Object.getPrototypeOf(val) === Object.prototype;
      } catch (e) {
        return false;
      }
    };
    var isDate = kindOfTest("Date");
    var isFile = kindOfTest("File");
    var isReactNativeBlob = (value) => {
      return !!(value && typeof value.uri !== "undefined");
    };
    var isReactNative = (formData) => formData && typeof formData.getParts !== "undefined";
    var isBlob = kindOfTest("Blob");
    var isFileList = kindOfTest("FileList");
    var isStream = (val) => isObject(val) && isFunction$1(val.pipe);
    function getGlobal() {
      if (typeof globalThis !== "undefined") return globalThis;
      if (typeof self !== "undefined") return self;
      if (typeof window !== "undefined") return window;
      if (typeof global !== "undefined") return global;
      return {};
    }
    var G = getGlobal();
    var FormDataCtor = typeof G.FormData !== "undefined" ? G.FormData : void 0;
    var isFormData = (thing) => {
      let kind;
      return thing && (FormDataCtor && thing instanceof FormDataCtor || isFunction$1(thing.append) && ((kind = kindOf(thing)) === "formdata" || // detect form-data instance
      kind === "object" && isFunction$1(thing.toString) && thing.toString() === "[object FormData]"));
    };
    var isURLSearchParams = kindOfTest("URLSearchParams");
    var [isReadableStream, isRequest, isResponse, isHeaders] = [
      "ReadableStream",
      "Request",
      "Response",
      "Headers"
    ].map(kindOfTest);
    var trim = (str) => {
      return str.trim ? str.trim() : str.replace(/^[\s\uFEFF\xA0]+|[\s\uFEFF\xA0]+$/g, "");
    };
    function forEach(obj, fn, { allOwnKeys = false } = {}) {
      if (obj === null || typeof obj === "undefined") {
        return;
      }
      let i;
      let l;
      if (typeof obj !== "object") {
        obj = [obj];
      }
      if (isArray(obj)) {
        for (i = 0, l = obj.length; i < l; i++) {
          fn.call(null, obj[i], i, obj);
        }
      } else {
        if (isBuffer(obj)) {
          return;
        }
        const keys = allOwnKeys ? Object.getOwnPropertyNames(obj) : Object.keys(obj);
        const len = keys.length;
        let key;
        for (i = 0; i < len; i++) {
          key = keys[i];
          fn.call(null, obj[key], key, obj);
        }
      }
    }
    function findKey(obj, key) {
      if (isBuffer(obj)) {
        return null;
      }
      key = key.toLowerCase();
      const keys = Object.keys(obj);
      let i = keys.length;
      let _key;
      while (i-- > 0) {
        _key = keys[i];
        if (key === _key.toLowerCase()) {
          return _key;
        }
      }
      return null;
    }
    var _global = (() => {
      if (typeof globalThis !== "undefined") return globalThis;
      return typeof self !== "undefined" ? self : typeof window !== "undefined" ? window : global;
    })();
    var isContextDefined = (context) => !isUndefined(context) && context !== _global;
    function merge() {
      const { caseless, skipUndefined } = isContextDefined(this) && this || {};
      const result = {};
      const assignValue = (val, key) => {
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
          return;
        }
        const targetKey = caseless && findKey(result, key) || key;
        if (isPlainObject(result[targetKey]) && isPlainObject(val)) {
          result[targetKey] = merge(result[targetKey], val);
        } else if (isPlainObject(val)) {
          result[targetKey] = merge({}, val);
        } else if (isArray(val)) {
          result[targetKey] = val.slice();
        } else if (!skipUndefined || !isUndefined(val)) {
          result[targetKey] = val;
        }
      };
      for (let i = 0, l = arguments.length; i < l; i++) {
        arguments[i] && forEach(arguments[i], assignValue);
      }
      return result;
    }
    var extend = (a, b, thisArg, { allOwnKeys } = {}) => {
      forEach(
        b,
        (val, key) => {
          if (thisArg && isFunction$1(val)) {
            Object.defineProperty(a, key, {
              value: bind(val, thisArg),
              writable: true,
              enumerable: true,
              configurable: true
            });
          } else {
            Object.defineProperty(a, key, {
              value: val,
              writable: true,
              enumerable: true,
              configurable: true
            });
          }
        },
        { allOwnKeys }
      );
      return a;
    };
    var stripBOM = (content) => {
      if (content.charCodeAt(0) === 65279) {
        content = content.slice(1);
      }
      return content;
    };
    var inherits = (constructor, superConstructor, props, descriptors) => {
      constructor.prototype = Object.create(superConstructor.prototype, descriptors);
      Object.defineProperty(constructor.prototype, "constructor", {
        value: constructor,
        writable: true,
        enumerable: false,
        configurable: true
      });
      Object.defineProperty(constructor, "super", {
        value: superConstructor.prototype
      });
      props && Object.assign(constructor.prototype, props);
    };
    var toFlatObject = (sourceObj, destObj, filter, propFilter) => {
      let props;
      let i;
      let prop;
      const merged = {};
      destObj = destObj || {};
      if (sourceObj == null) return destObj;
      do {
        props = Object.getOwnPropertyNames(sourceObj);
        i = props.length;
        while (i-- > 0) {
          prop = props[i];
          if ((!propFilter || propFilter(prop, sourceObj, destObj)) && !merged[prop]) {
            destObj[prop] = sourceObj[prop];
            merged[prop] = true;
          }
        }
        sourceObj = filter !== false && getPrototypeOf(sourceObj);
      } while (sourceObj && (!filter || filter(sourceObj, destObj)) && sourceObj !== Object.prototype);
      return destObj;
    };
    var endsWith = (str, searchString, position) => {
      str = String(str);
      if (position === void 0 || position > str.length) {
        position = str.length;
      }
      position -= searchString.length;
      const lastIndex = str.indexOf(searchString, position);
      return lastIndex !== -1 && lastIndex === position;
    };
    var toArray = (thing) => {
      if (!thing) return null;
      if (isArray(thing)) return thing;
      let i = thing.length;
      if (!isNumber(i)) return null;
      const arr = new Array(i);
      while (i-- > 0) {
        arr[i] = thing[i];
      }
      return arr;
    };
    var isTypedArray = /* @__PURE__ */ ((TypedArray) => {
      return (thing) => {
        return TypedArray && thing instanceof TypedArray;
      };
    })(typeof Uint8Array !== "undefined" && getPrototypeOf(Uint8Array));
    var forEachEntry = (obj, fn) => {
      const generator = obj && obj[iterator];
      const _iterator = generator.call(obj);
      let result;
      while ((result = _iterator.next()) && !result.done) {
        const pair = result.value;
        fn.call(obj, pair[0], pair[1]);
      }
    };
    var matchAll = (regExp, str) => {
      let matches;
      const arr = [];
      while ((matches = regExp.exec(str)) !== null) {
        arr.push(matches);
      }
      return arr;
    };
    var isHTMLForm = kindOfTest("HTMLFormElement");
    var toCamelCase = (str) => {
      return str.toLowerCase().replace(/[-_\s]([a-z\d])(\w*)/g, function replacer(m, p1, p2) {
        return p1.toUpperCase() + p2;
      });
    };
    var hasOwnProperty = (({ hasOwnProperty: hasOwnProperty2 }) => (obj, prop) => hasOwnProperty2.call(obj, prop))(Object.prototype);
    var isRegExp = kindOfTest("RegExp");
    var reduceDescriptors = (obj, reducer) => {
      const descriptors = Object.getOwnPropertyDescriptors(obj);
      const reducedDescriptors = {};
      forEach(descriptors, (descriptor, name) => {
        let ret;
        if ((ret = reducer(descriptor, name, obj)) !== false) {
          reducedDescriptors[name] = ret || descriptor;
        }
      });
      Object.defineProperties(obj, reducedDescriptors);
    };
    var freezeMethods = (obj) => {
      reduceDescriptors(obj, (descriptor, name) => {
        if (isFunction$1(obj) && ["arguments", "caller", "callee"].indexOf(name) !== -1) {
          return false;
        }
        const value = obj[name];
        if (!isFunction$1(value)) return;
        descriptor.enumerable = false;
        if ("writable" in descriptor) {
          descriptor.writable = false;
          return;
        }
        if (!descriptor.set) {
          descriptor.set = () => {
            throw Error("Can not rewrite read-only method '" + name + "'");
          };
        }
      });
    };
    var toObjectSet = (arrayOrString, delimiter) => {
      const obj = {};
      const define = (arr) => {
        arr.forEach((value) => {
          obj[value] = true;
        });
      };
      isArray(arrayOrString) ? define(arrayOrString) : define(String(arrayOrString).split(delimiter));
      return obj;
    };
    var noop = () => {
    };
    var toFiniteNumber = (value, defaultValue) => {
      return value != null && Number.isFinite(value = +value) ? value : defaultValue;
    };
    function isSpecCompliantForm(thing) {
      return !!(thing && isFunction$1(thing.append) && thing[toStringTag] === "FormData" && thing[iterator]);
    }
    var toJSONObject = (obj) => {
      const stack = new Array(10);
      const visit = (source, i) => {
        if (isObject(source)) {
          if (stack.indexOf(source) >= 0) {
            return;
          }
          if (isBuffer(source)) {
            return source;
          }
          if (!("toJSON" in source)) {
            stack[i] = source;
            const target = isArray(source) ? [] : {};
            forEach(source, (value, key) => {
              const reducedValue = visit(value, i + 1);
              !isUndefined(reducedValue) && (target[key] = reducedValue);
            });
            stack[i] = void 0;
            return target;
          }
        }
        return source;
      };
      return visit(obj, 0);
    };
    var isAsyncFn = kindOfTest("AsyncFunction");
    var isThenable = (thing) => thing && (isObject(thing) || isFunction$1(thing)) && isFunction$1(thing.then) && isFunction$1(thing.catch);
    var _setImmediate = ((setImmediateSupported, postMessageSupported) => {
      if (setImmediateSupported) {
        return setImmediate;
      }
      return postMessageSupported ? ((token, callbacks) => {
        _global.addEventListener(
          "message",
          ({ source, data }) => {
            if (source === _global && data === token) {
              callbacks.length && callbacks.shift()();
            }
          },
          false
        );
        return (cb) => {
          callbacks.push(cb);
          _global.postMessage(token, "*");
        };
      })(`axios@${Math.random()}`, []) : (cb) => setTimeout(cb);
    })(typeof setImmediate === "function", isFunction$1(_global.postMessage));
    var asap = typeof queueMicrotask !== "undefined" ? queueMicrotask.bind(_global) : typeof process !== "undefined" && process.nextTick || _setImmediate;
    var isIterable = (thing) => thing != null && isFunction$1(thing[iterator]);
    var utils$1 = {
      isArray,
      isArrayBuffer,
      isBuffer,
      isFormData,
      isArrayBufferView,
      isString,
      isNumber,
      isBoolean,
      isObject,
      isPlainObject,
      isEmptyObject,
      isReadableStream,
      isRequest,
      isResponse,
      isHeaders,
      isUndefined,
      isDate,
      isFile,
      isReactNativeBlob,
      isReactNative,
      isBlob,
      isRegExp,
      isFunction: isFunction$1,
      isStream,
      isURLSearchParams,
      isTypedArray,
      isFileList,
      forEach,
      merge,
      extend,
      trim,
      stripBOM,
      inherits,
      toFlatObject,
      kindOf,
      kindOfTest,
      endsWith,
      toArray,
      forEachEntry,
      matchAll,
      isHTMLForm,
      hasOwnProperty,
      hasOwnProp: hasOwnProperty,
      // an alias to avoid ESLint no-prototype-builtins detection
      reduceDescriptors,
      freezeMethods,
      toObjectSet,
      toCamelCase,
      noop,
      toFiniteNumber,
      findKey,
      global: _global,
      isContextDefined,
      isSpecCompliantForm,
      toJSONObject,
      isAsyncFn,
      isThenable,
      setImmediate: _setImmediate,
      asap,
      isIterable
    };
    var AxiosError = class _AxiosError extends Error {
      static from(error, code, config, request, response, customProps) {
        const axiosError = new _AxiosError(error.message, code || error.code, config, request, response);
        axiosError.cause = error;
        axiosError.name = error.name;
        if (error.status != null && axiosError.status == null) {
          axiosError.status = error.status;
        }
        customProps && Object.assign(axiosError, customProps);
        return axiosError;
      }
      /**
       * Create an Error with the specified message, config, error code, request and response.
       *
       * @param {string} message The error message.
       * @param {string} [code] The error code (for example, 'ECONNABORTED').
       * @param {Object} [config] The config.
       * @param {Object} [request] The request.
       * @param {Object} [response] The response.
       *
       * @returns {Error} The created error.
       */
      constructor(message, code, config, request, response) {
        super(message);
        Object.defineProperty(this, "message", {
          value: message,
          enumerable: true,
          writable: true,
          configurable: true
        });
        this.name = "AxiosError";
        this.isAxiosError = true;
        code && (this.code = code);
        config && (this.config = config);
        request && (this.request = request);
        if (response) {
          this.response = response;
          this.status = response.status;
        }
      }
      toJSON() {
        return {
          // Standard
          message: this.message,
          name: this.name,
          // Microsoft
          description: this.description,
          number: this.number,
          // Mozilla
          fileName: this.fileName,
          lineNumber: this.lineNumber,
          columnNumber: this.columnNumber,
          stack: this.stack,
          // Axios
          config: utils$1.toJSONObject(this.config),
          code: this.code,
          status: this.status
        };
      }
    };
    AxiosError.ERR_BAD_OPTION_VALUE = "ERR_BAD_OPTION_VALUE";
    AxiosError.ERR_BAD_OPTION = "ERR_BAD_OPTION";
    AxiosError.ECONNABORTED = "ECONNABORTED";
    AxiosError.ETIMEDOUT = "ETIMEDOUT";
    AxiosError.ERR_NETWORK = "ERR_NETWORK";
    AxiosError.ERR_FR_TOO_MANY_REDIRECTS = "ERR_FR_TOO_MANY_REDIRECTS";
    AxiosError.ERR_DEPRECATED = "ERR_DEPRECATED";
    AxiosError.ERR_BAD_RESPONSE = "ERR_BAD_RESPONSE";
    AxiosError.ERR_BAD_REQUEST = "ERR_BAD_REQUEST";
    AxiosError.ERR_CANCELED = "ERR_CANCELED";
    AxiosError.ERR_NOT_SUPPORT = "ERR_NOT_SUPPORT";
    AxiosError.ERR_INVALID_URL = "ERR_INVALID_URL";
    var AxiosError$1 = AxiosError;
    function isVisitable(thing) {
      return utils$1.isPlainObject(thing) || utils$1.isArray(thing);
    }
    function removeBrackets(key) {
      return utils$1.endsWith(key, "[]") ? key.slice(0, -2) : key;
    }
    function renderKey(path, key, dots) {
      if (!path) return key;
      return path.concat(key).map(function each(token, i) {
        token = removeBrackets(token);
        return !dots && i ? "[" + token + "]" : token;
      }).join(dots ? "." : "");
    }
    function isFlatArray(arr) {
      return utils$1.isArray(arr) && !arr.some(isVisitable);
    }
    var predicates = utils$1.toFlatObject(utils$1, {}, null, function filter(prop) {
      return /^is[A-Z]/.test(prop);
    });
    function toFormData(obj, formData, options) {
      if (!utils$1.isObject(obj)) {
        throw new TypeError("target must be an object");
      }
      formData = formData || new (FormData__default["default"] || FormData)();
      options = utils$1.toFlatObject(
        options,
        {
          metaTokens: true,
          dots: false,
          indexes: false
        },
        false,
        function defined(option, source) {
          return !utils$1.isUndefined(source[option]);
        }
      );
      const metaTokens = options.metaTokens;
      const visitor = options.visitor || defaultVisitor;
      const dots = options.dots;
      const indexes = options.indexes;
      const _Blob = options.Blob || typeof Blob !== "undefined" && Blob;
      const useBlob = _Blob && utils$1.isSpecCompliantForm(formData);
      if (!utils$1.isFunction(visitor)) {
        throw new TypeError("visitor must be a function");
      }
      function convertValue(value) {
        if (value === null) return "";
        if (utils$1.isDate(value)) {
          return value.toISOString();
        }
        if (utils$1.isBoolean(value)) {
          return value.toString();
        }
        if (!useBlob && utils$1.isBlob(value)) {
          throw new AxiosError$1("Blob is not supported. Use a Buffer instead.");
        }
        if (utils$1.isArrayBuffer(value) || utils$1.isTypedArray(value)) {
          return useBlob && typeof Blob === "function" ? new Blob([value]) : Buffer.from(value);
        }
        return value;
      }
      function defaultVisitor(value, key, path) {
        let arr = value;
        if (utils$1.isReactNative(formData) && utils$1.isReactNativeBlob(value)) {
          formData.append(renderKey(path, key, dots), convertValue(value));
          return false;
        }
        if (value && !path && typeof value === "object") {
          if (utils$1.endsWith(key, "{}")) {
            key = metaTokens ? key : key.slice(0, -2);
            value = JSON.stringify(value);
          } else if (utils$1.isArray(value) && isFlatArray(value) || (utils$1.isFileList(value) || utils$1.endsWith(key, "[]")) && (arr = utils$1.toArray(value))) {
            key = removeBrackets(key);
            arr.forEach(function each(el, index) {
              !(utils$1.isUndefined(el) || el === null) && formData.append(
                // eslint-disable-next-line no-nested-ternary
                indexes === true ? renderKey([key], index, dots) : indexes === null ? key : key + "[]",
                convertValue(el)
              );
            });
            return false;
          }
        }
        if (isVisitable(value)) {
          return true;
        }
        formData.append(renderKey(path, key, dots), convertValue(value));
        return false;
      }
      const stack = [];
      const exposedHelpers = Object.assign(predicates, {
        defaultVisitor,
        convertValue,
        isVisitable
      });
      function build(value, path) {
        if (utils$1.isUndefined(value)) return;
        if (stack.indexOf(value) !== -1) {
          throw Error("Circular reference detected in " + path.join("."));
        }
        stack.push(value);
        utils$1.forEach(value, function each(el, key) {
          const result = !(utils$1.isUndefined(el) || el === null) && visitor.call(formData, el, utils$1.isString(key) ? key.trim() : key, path, exposedHelpers);
          if (result === true) {
            build(el, path ? path.concat(key) : [key]);
          }
        });
        stack.pop();
      }
      if (!utils$1.isObject(obj)) {
        throw new TypeError("data must be an object");
      }
      build(obj);
      return formData;
    }
    function encode$1(str) {
      const charMap = {
        "!": "%21",
        "'": "%27",
        "(": "%28",
        ")": "%29",
        "~": "%7E",
        "%20": "+",
        "%00": "\0"
      };
      return encodeURIComponent(str).replace(/[!'()~]|%20|%00/g, function replacer(match) {
        return charMap[match];
      });
    }
    function AxiosURLSearchParams(params, options) {
      this._pairs = [];
      params && toFormData(params, this, options);
    }
    var prototype = AxiosURLSearchParams.prototype;
    prototype.append = function append(name, value) {
      this._pairs.push([name, value]);
    };
    prototype.toString = function toString2(encoder) {
      const _encode = encoder ? function(value) {
        return encoder.call(this, value, encode$1);
      } : encode$1;
      return this._pairs.map(function each(pair) {
        return _encode(pair[0]) + "=" + _encode(pair[1]);
      }, "").join("&");
    };
    function encode(val) {
      return encodeURIComponent(val).replace(/%3A/gi, ":").replace(/%24/g, "$").replace(/%2C/gi, ",").replace(/%20/g, "+");
    }
    function buildURL(url2, params, options) {
      if (!params) {
        return url2;
      }
      const _encode = options && options.encode || encode;
      const _options = utils$1.isFunction(options) ? {
        serialize: options
      } : options;
      const serializeFn = _options && _options.serialize;
      let serializedParams;
      if (serializeFn) {
        serializedParams = serializeFn(params, _options);
      } else {
        serializedParams = utils$1.isURLSearchParams(params) ? params.toString() : new AxiosURLSearchParams(params, _options).toString(_encode);
      }
      if (serializedParams) {
        const hashmarkIndex = url2.indexOf("#");
        if (hashmarkIndex !== -1) {
          url2 = url2.slice(0, hashmarkIndex);
        }
        url2 += (url2.indexOf("?") === -1 ? "?" : "&") + serializedParams;
      }
      return url2;
    }
    var InterceptorManager = class {
      constructor() {
        this.handlers = [];
      }
      /**
       * Add a new interceptor to the stack
       *
       * @param {Function} fulfilled The function to handle `then` for a `Promise`
       * @param {Function} rejected The function to handle `reject` for a `Promise`
       * @param {Object} options The options for the interceptor, synchronous and runWhen
       *
       * @return {Number} An ID used to remove interceptor later
       */
      use(fulfilled, rejected, options) {
        this.handlers.push({
          fulfilled,
          rejected,
          synchronous: options ? options.synchronous : false,
          runWhen: options ? options.runWhen : null
        });
        return this.handlers.length - 1;
      }
      /**
       * Remove an interceptor from the stack
       *
       * @param {Number} id The ID that was returned by `use`
       *
       * @returns {void}
       */
      eject(id) {
        if (this.handlers[id]) {
          this.handlers[id] = null;
        }
      }
      /**
       * Clear all interceptors from the stack
       *
       * @returns {void}
       */
      clear() {
        if (this.handlers) {
          this.handlers = [];
        }
      }
      /**
       * Iterate over all the registered interceptors
       *
       * This method is particularly useful for skipping over any
       * interceptors that may have become `null` calling `eject`.
       *
       * @param {Function} fn The function to call for each interceptor
       *
       * @returns {void}
       */
      forEach(fn) {
        utils$1.forEach(this.handlers, function forEachHandler(h) {
          if (h !== null) {
            fn(h);
          }
        });
      }
    };
    var InterceptorManager$1 = InterceptorManager;
    var transitionalDefaults = {
      silentJSONParsing: true,
      forcedJSONParsing: true,
      clarifyTimeoutError: false,
      legacyInterceptorReqResOrdering: true
    };
    var URLSearchParams = url__default["default"].URLSearchParams;
    var ALPHA = "abcdefghijklmnopqrstuvwxyz";
    var DIGIT = "0123456789";
    var ALPHABET = {
      DIGIT,
      ALPHA,
      ALPHA_DIGIT: ALPHA + ALPHA.toUpperCase() + DIGIT
    };
    var generateString = (size = 16, alphabet = ALPHABET.ALPHA_DIGIT) => {
      let str = "";
      const { length } = alphabet;
      const randomValues = new Uint32Array(size);
      crypto__default["default"].randomFillSync(randomValues);
      for (let i = 0; i < size; i++) {
        str += alphabet[randomValues[i] % length];
      }
      return str;
    };
    var platform$1 = {
      isNode: true,
      classes: {
        URLSearchParams,
        FormData: FormData__default["default"],
        Blob: typeof Blob !== "undefined" && Blob || null
      },
      ALPHABET,
      generateString,
      protocols: ["http", "https", "file", "data"]
    };
    var hasBrowserEnv = typeof window !== "undefined" && typeof document !== "undefined";
    var _navigator = typeof navigator === "object" && navigator || void 0;
    var hasStandardBrowserEnv = hasBrowserEnv && (!_navigator || ["ReactNative", "NativeScript", "NS"].indexOf(_navigator.product) < 0);
    var hasStandardBrowserWebWorkerEnv = (() => {
      return typeof WorkerGlobalScope !== "undefined" && // eslint-disable-next-line no-undef
      self instanceof WorkerGlobalScope && typeof self.importScripts === "function";
    })();
    var origin = hasBrowserEnv && window.location.href || "http://localhost";
    var utils = /* @__PURE__ */ Object.freeze({
      __proto__: null,
      hasBrowserEnv,
      hasStandardBrowserWebWorkerEnv,
      hasStandardBrowserEnv,
      navigator: _navigator,
      origin
    });
    var platform = {
      ...utils,
      ...platform$1
    };
    function toURLEncodedForm(data, options) {
      return toFormData(data, new platform.classes.URLSearchParams(), {
        visitor: function(value, key, path, helpers) {
          if (platform.isNode && utils$1.isBuffer(value)) {
            this.append(key, value.toString("base64"));
            return false;
          }
          return helpers.defaultVisitor.apply(this, arguments);
        },
        ...options
      });
    }
    function parsePropPath(name) {
      return utils$1.matchAll(/\w+|\[(\w*)]/g, name).map((match) => {
        return match[0] === "[]" ? "" : match[1] || match[0];
      });
    }
    function arrayToObject(arr) {
      const obj = {};
      const keys = Object.keys(arr);
      let i;
      const len = keys.length;
      let key;
      for (i = 0; i < len; i++) {
        key = keys[i];
        obj[key] = arr[key];
      }
      return obj;
    }
    function formDataToJSON(formData) {
      function buildPath(path, value, target, index) {
        let name = path[index++];
        if (name === "__proto__") return true;
        const isNumericKey = Number.isFinite(+name);
        const isLast = index >= path.length;
        name = !name && utils$1.isArray(target) ? target.length : name;
        if (isLast) {
          if (utils$1.hasOwnProp(target, name)) {
            target[name] = [target[name], value];
          } else {
            target[name] = value;
          }
          return !isNumericKey;
        }
        if (!target[name] || !utils$1.isObject(target[name])) {
          target[name] = [];
        }
        const result = buildPath(path, value, target[name], index);
        if (result && utils$1.isArray(target[name])) {
          target[name] = arrayToObject(target[name]);
        }
        return !isNumericKey;
      }
      if (utils$1.isFormData(formData) && utils$1.isFunction(formData.entries)) {
        const obj = {};
        utils$1.forEachEntry(formData, (name, value) => {
          buildPath(parsePropPath(name), value, obj, 0);
        });
        return obj;
      }
      return null;
    }
    function stringifySafely(rawValue, parser, encoder) {
      if (utils$1.isString(rawValue)) {
        try {
          (parser || JSON.parse)(rawValue);
          return utils$1.trim(rawValue);
        } catch (e) {
          if (e.name !== "SyntaxError") {
            throw e;
          }
        }
      }
      return (encoder || JSON.stringify)(rawValue);
    }
    var defaults = {
      transitional: transitionalDefaults,
      adapter: ["xhr", "http", "fetch"],
      transformRequest: [
        function transformRequest(data, headers) {
          const contentType = headers.getContentType() || "";
          const hasJSONContentType = contentType.indexOf("application/json") > -1;
          const isObjectPayload = utils$1.isObject(data);
          if (isObjectPayload && utils$1.isHTMLForm(data)) {
            data = new FormData(data);
          }
          const isFormData2 = utils$1.isFormData(data);
          if (isFormData2) {
            return hasJSONContentType ? JSON.stringify(formDataToJSON(data)) : data;
          }
          if (utils$1.isArrayBuffer(data) || utils$1.isBuffer(data) || utils$1.isStream(data) || utils$1.isFile(data) || utils$1.isBlob(data) || utils$1.isReadableStream(data)) {
            return data;
          }
          if (utils$1.isArrayBufferView(data)) {
            return data.buffer;
          }
          if (utils$1.isURLSearchParams(data)) {
            headers.setContentType("application/x-www-form-urlencoded;charset=utf-8", false);
            return data.toString();
          }
          let isFileList2;
          if (isObjectPayload) {
            if (contentType.indexOf("application/x-www-form-urlencoded") > -1) {
              return toURLEncodedForm(data, this.formSerializer).toString();
            }
            if ((isFileList2 = utils$1.isFileList(data)) || contentType.indexOf("multipart/form-data") > -1) {
              const _FormData = this.env && this.env.FormData;
              return toFormData(
                isFileList2 ? { "files[]": data } : data,
                _FormData && new _FormData(),
                this.formSerializer
              );
            }
          }
          if (isObjectPayload || hasJSONContentType) {
            headers.setContentType("application/json", false);
            return stringifySafely(data);
          }
          return data;
        }
      ],
      transformResponse: [
        function transformResponse(data) {
          const transitional = this.transitional || defaults.transitional;
          const forcedJSONParsing = transitional && transitional.forcedJSONParsing;
          const JSONRequested = this.responseType === "json";
          if (utils$1.isResponse(data) || utils$1.isReadableStream(data)) {
            return data;
          }
          if (data && utils$1.isString(data) && (forcedJSONParsing && !this.responseType || JSONRequested)) {
            const silentJSONParsing = transitional && transitional.silentJSONParsing;
            const strictJSONParsing = !silentJSONParsing && JSONRequested;
            try {
              return JSON.parse(data, this.parseReviver);
            } catch (e) {
              if (strictJSONParsing) {
                if (e.name === "SyntaxError") {
                  throw AxiosError$1.from(e, AxiosError$1.ERR_BAD_RESPONSE, this, null, this.response);
                }
                throw e;
              }
            }
          }
          return data;
        }
      ],
      /**
       * A timeout in milliseconds to abort a request. If set to 0 (default) a
       * timeout is not created.
       */
      timeout: 0,
      xsrfCookieName: "XSRF-TOKEN",
      xsrfHeaderName: "X-XSRF-TOKEN",
      maxContentLength: -1,
      maxBodyLength: -1,
      env: {
        FormData: platform.classes.FormData,
        Blob: platform.classes.Blob
      },
      validateStatus: function validateStatus(status) {
        return status >= 200 && status < 300;
      },
      headers: {
        common: {
          Accept: "application/json, text/plain, */*",
          "Content-Type": void 0
        }
      }
    };
    utils$1.forEach(["delete", "get", "head", "post", "put", "patch"], (method) => {
      defaults.headers[method] = {};
    });
    var defaults$1 = defaults;
    var ignoreDuplicateOf = utils$1.toObjectSet([
      "age",
      "authorization",
      "content-length",
      "content-type",
      "etag",
      "expires",
      "from",
      "host",
      "if-modified-since",
      "if-unmodified-since",
      "last-modified",
      "location",
      "max-forwards",
      "proxy-authorization",
      "referer",
      "retry-after",
      "user-agent"
    ]);
    var parseHeaders = (rawHeaders) => {
      const parsed = {};
      let key;
      let val;
      let i;
      rawHeaders && rawHeaders.split("\n").forEach(function parser(line) {
        i = line.indexOf(":");
        key = line.substring(0, i).trim().toLowerCase();
        val = line.substring(i + 1).trim();
        if (!key || parsed[key] && ignoreDuplicateOf[key]) {
          return;
        }
        if (key === "set-cookie") {
          if (parsed[key]) {
            parsed[key].push(val);
          } else {
            parsed[key] = [val];
          }
        } else {
          parsed[key] = parsed[key] ? parsed[key] + ", " + val : val;
        }
      });
      return parsed;
    };
    var $internals = /* @__PURE__ */ Symbol("internals");
    function normalizeHeader(header) {
      return header && String(header).trim().toLowerCase();
    }
    function normalizeValue(value) {
      if (value === false || value == null) {
        return value;
      }
      return utils$1.isArray(value) ? value.map(normalizeValue) : String(value);
    }
    function parseTokens(str) {
      const tokens = /* @__PURE__ */ Object.create(null);
      const tokensRE = /([^\s,;=]+)\s*(?:=\s*([^,;]+))?/g;
      let match;
      while (match = tokensRE.exec(str)) {
        tokens[match[1]] = match[2];
      }
      return tokens;
    }
    var isValidHeaderName = (str) => /^[-_a-zA-Z0-9^`|~,!#$%&'*+.]+$/.test(str.trim());
    function matchHeaderValue(context, value, header, filter, isHeaderNameFilter) {
      if (utils$1.isFunction(filter)) {
        return filter.call(this, value, header);
      }
      if (isHeaderNameFilter) {
        value = header;
      }
      if (!utils$1.isString(value)) return;
      if (utils$1.isString(filter)) {
        return value.indexOf(filter) !== -1;
      }
      if (utils$1.isRegExp(filter)) {
        return filter.test(value);
      }
    }
    function formatHeader(header) {
      return header.trim().toLowerCase().replace(/([a-z\d])(\w*)/g, (w, char, str) => {
        return char.toUpperCase() + str;
      });
    }
    function buildAccessors(obj, header) {
      const accessorName = utils$1.toCamelCase(" " + header);
      ["get", "set", "has"].forEach((methodName) => {
        Object.defineProperty(obj, methodName + accessorName, {
          value: function(arg1, arg2, arg3) {
            return this[methodName].call(this, header, arg1, arg2, arg3);
          },
          configurable: true
        });
      });
    }
    var AxiosHeaders = class {
      constructor(headers) {
        headers && this.set(headers);
      }
      set(header, valueOrRewrite, rewrite) {
        const self2 = this;
        function setHeader(_value, _header, _rewrite) {
          const lHeader = normalizeHeader(_header);
          if (!lHeader) {
            throw new Error("header name must be a non-empty string");
          }
          const key = utils$1.findKey(self2, lHeader);
          if (!key || self2[key] === void 0 || _rewrite === true || _rewrite === void 0 && self2[key] !== false) {
            self2[key || _header] = normalizeValue(_value);
          }
        }
        const setHeaders = (headers, _rewrite) => utils$1.forEach(headers, (_value, _header) => setHeader(_value, _header, _rewrite));
        if (utils$1.isPlainObject(header) || header instanceof this.constructor) {
          setHeaders(header, valueOrRewrite);
        } else if (utils$1.isString(header) && (header = header.trim()) && !isValidHeaderName(header)) {
          setHeaders(parseHeaders(header), valueOrRewrite);
        } else if (utils$1.isObject(header) && utils$1.isIterable(header)) {
          let obj = {}, dest, key;
          for (const entry of header) {
            if (!utils$1.isArray(entry)) {
              throw TypeError("Object iterator must return a key-value pair");
            }
            obj[key = entry[0]] = (dest = obj[key]) ? utils$1.isArray(dest) ? [...dest, entry[1]] : [dest, entry[1]] : entry[1];
          }
          setHeaders(obj, valueOrRewrite);
        } else {
          header != null && setHeader(valueOrRewrite, header, rewrite);
        }
        return this;
      }
      get(header, parser) {
        header = normalizeHeader(header);
        if (header) {
          const key = utils$1.findKey(this, header);
          if (key) {
            const value = this[key];
            if (!parser) {
              return value;
            }
            if (parser === true) {
              return parseTokens(value);
            }
            if (utils$1.isFunction(parser)) {
              return parser.call(this, value, key);
            }
            if (utils$1.isRegExp(parser)) {
              return parser.exec(value);
            }
            throw new TypeError("parser must be boolean|regexp|function");
          }
        }
      }
      has(header, matcher) {
        header = normalizeHeader(header);
        if (header) {
          const key = utils$1.findKey(this, header);
          return !!(key && this[key] !== void 0 && (!matcher || matchHeaderValue(this, this[key], key, matcher)));
        }
        return false;
      }
      delete(header, matcher) {
        const self2 = this;
        let deleted = false;
        function deleteHeader(_header) {
          _header = normalizeHeader(_header);
          if (_header) {
            const key = utils$1.findKey(self2, _header);
            if (key && (!matcher || matchHeaderValue(self2, self2[key], key, matcher))) {
              delete self2[key];
              deleted = true;
            }
          }
        }
        if (utils$1.isArray(header)) {
          header.forEach(deleteHeader);
        } else {
          deleteHeader(header);
        }
        return deleted;
      }
      clear(matcher) {
        const keys = Object.keys(this);
        let i = keys.length;
        let deleted = false;
        while (i--) {
          const key = keys[i];
          if (!matcher || matchHeaderValue(this, this[key], key, matcher, true)) {
            delete this[key];
            deleted = true;
          }
        }
        return deleted;
      }
      normalize(format) {
        const self2 = this;
        const headers = {};
        utils$1.forEach(this, (value, header) => {
          const key = utils$1.findKey(headers, header);
          if (key) {
            self2[key] = normalizeValue(value);
            delete self2[header];
            return;
          }
          const normalized = format ? formatHeader(header) : String(header).trim();
          if (normalized !== header) {
            delete self2[header];
          }
          self2[normalized] = normalizeValue(value);
          headers[normalized] = true;
        });
        return this;
      }
      concat(...targets) {
        return this.constructor.concat(this, ...targets);
      }
      toJSON(asStrings) {
        const obj = /* @__PURE__ */ Object.create(null);
        utils$1.forEach(this, (value, header) => {
          value != null && value !== false && (obj[header] = asStrings && utils$1.isArray(value) ? value.join(", ") : value);
        });
        return obj;
      }
      [Symbol.iterator]() {
        return Object.entries(this.toJSON())[Symbol.iterator]();
      }
      toString() {
        return Object.entries(this.toJSON()).map(([header, value]) => header + ": " + value).join("\n");
      }
      getSetCookie() {
        return this.get("set-cookie") || [];
      }
      get [Symbol.toStringTag]() {
        return "AxiosHeaders";
      }
      static from(thing) {
        return thing instanceof this ? thing : new this(thing);
      }
      static concat(first, ...targets) {
        const computed = new this(first);
        targets.forEach((target) => computed.set(target));
        return computed;
      }
      static accessor(header) {
        const internals = this[$internals] = this[$internals] = {
          accessors: {}
        };
        const accessors = internals.accessors;
        const prototype2 = this.prototype;
        function defineAccessor(_header) {
          const lHeader = normalizeHeader(_header);
          if (!accessors[lHeader]) {
            buildAccessors(prototype2, _header);
            accessors[lHeader] = true;
          }
        }
        utils$1.isArray(header) ? header.forEach(defineAccessor) : defineAccessor(header);
        return this;
      }
    };
    AxiosHeaders.accessor([
      "Content-Type",
      "Content-Length",
      "Accept",
      "Accept-Encoding",
      "User-Agent",
      "Authorization"
    ]);
    utils$1.reduceDescriptors(AxiosHeaders.prototype, ({ value }, key) => {
      let mapped = key[0].toUpperCase() + key.slice(1);
      return {
        get: () => value,
        set(headerValue) {
          this[mapped] = headerValue;
        }
      };
    });
    utils$1.freezeMethods(AxiosHeaders);
    var AxiosHeaders$1 = AxiosHeaders;
    function transformData(fns, response) {
      const config = this || defaults$1;
      const context = response || config;
      const headers = AxiosHeaders$1.from(context.headers);
      let data = context.data;
      utils$1.forEach(fns, function transform(fn) {
        data = fn.call(config, data, headers.normalize(), response ? response.status : void 0);
      });
      headers.normalize();
      return data;
    }
    function isCancel(value) {
      return !!(value && value.__CANCEL__);
    }
    var CanceledError = class extends AxiosError$1 {
      /**
       * A `CanceledError` is an object that is thrown when an operation is canceled.
       *
       * @param {string=} message The message.
       * @param {Object=} config The config.
       * @param {Object=} request The request.
       *
       * @returns {CanceledError} The created error.
       */
      constructor(message, config, request) {
        super(message == null ? "canceled" : message, AxiosError$1.ERR_CANCELED, config, request);
        this.name = "CanceledError";
        this.__CANCEL__ = true;
      }
    };
    var CanceledError$1 = CanceledError;
    function settle(resolve, reject, response) {
      const validateStatus = response.config.validateStatus;
      if (!response.status || !validateStatus || validateStatus(response.status)) {
        resolve(response);
      } else {
        reject(
          new AxiosError$1(
            "Request failed with status code " + response.status,
            [AxiosError$1.ERR_BAD_REQUEST, AxiosError$1.ERR_BAD_RESPONSE][Math.floor(response.status / 100) - 4],
            response.config,
            response.request,
            response
          )
        );
      }
    }
    function isAbsoluteURL(url2) {
      if (typeof url2 !== "string") {
        return false;
      }
      return /^([a-z][a-z\d+\-.]*:)?\/\//i.test(url2);
    }
    function combineURLs(baseURL, relativeURL) {
      return relativeURL ? baseURL.replace(/\/?\/$/, "") + "/" + relativeURL.replace(/^\/+/, "") : baseURL;
    }
    function buildFullPath(baseURL, requestedURL, allowAbsoluteUrls) {
      let isRelativeUrl = !isAbsoluteURL(requestedURL);
      if (baseURL && (isRelativeUrl || allowAbsoluteUrls == false)) {
        return combineURLs(baseURL, requestedURL);
      }
      return requestedURL;
    }
    var VERSION = "1.13.6";
    function parseProtocol(url2) {
      const match = /^([-+\w]{1,25})(:?\/\/|:)/.exec(url2);
      return match && match[1] || "";
    }
    var DATA_URL_PATTERN = /^(?:([^;]+);)?(?:[^;]+;)?(base64|),([\s\S]*)$/;
    function fromDataURI(uri, asBlob, options) {
      const _Blob = options && options.Blob || platform.classes.Blob;
      const protocol = parseProtocol(uri);
      if (asBlob === void 0 && _Blob) {
        asBlob = true;
      }
      if (protocol === "data") {
        uri = protocol.length ? uri.slice(protocol.length + 1) : uri;
        const match = DATA_URL_PATTERN.exec(uri);
        if (!match) {
          throw new AxiosError$1("Invalid URL", AxiosError$1.ERR_INVALID_URL);
        }
        const mime = match[1];
        const isBase64 = match[2];
        const body = match[3];
        const buffer = Buffer.from(decodeURIComponent(body), isBase64 ? "base64" : "utf8");
        if (asBlob) {
          if (!_Blob) {
            throw new AxiosError$1("Blob is not supported", AxiosError$1.ERR_NOT_SUPPORT);
          }
          return new _Blob([buffer], { type: mime });
        }
        return buffer;
      }
      throw new AxiosError$1("Unsupported protocol " + protocol, AxiosError$1.ERR_NOT_SUPPORT);
    }
    var kInternals = /* @__PURE__ */ Symbol("internals");
    var AxiosTransformStream = class extends stream__default["default"].Transform {
      constructor(options) {
        options = utils$1.toFlatObject(
          options,
          {
            maxRate: 0,
            chunkSize: 64 * 1024,
            minChunkSize: 100,
            timeWindow: 500,
            ticksRate: 2,
            samplesCount: 15
          },
          null,
          (prop, source) => {
            return !utils$1.isUndefined(source[prop]);
          }
        );
        super({
          readableHighWaterMark: options.chunkSize
        });
        const internals = this[kInternals] = {
          timeWindow: options.timeWindow,
          chunkSize: options.chunkSize,
          maxRate: options.maxRate,
          minChunkSize: options.minChunkSize,
          bytesSeen: 0,
          isCaptured: false,
          notifiedBytesLoaded: 0,
          ts: Date.now(),
          bytes: 0,
          onReadCallback: null
        };
        this.on("newListener", (event) => {
          if (event === "progress") {
            if (!internals.isCaptured) {
              internals.isCaptured = true;
            }
          }
        });
      }
      _read(size) {
        const internals = this[kInternals];
        if (internals.onReadCallback) {
          internals.onReadCallback();
        }
        return super._read(size);
      }
      _transform(chunk, encoding, callback) {
        const internals = this[kInternals];
        const maxRate = internals.maxRate;
        const readableHighWaterMark = this.readableHighWaterMark;
        const timeWindow = internals.timeWindow;
        const divider = 1e3 / timeWindow;
        const bytesThreshold = maxRate / divider;
        const minChunkSize = internals.minChunkSize !== false ? Math.max(internals.minChunkSize, bytesThreshold * 0.01) : 0;
        const pushChunk = (_chunk, _callback) => {
          const bytes = Buffer.byteLength(_chunk);
          internals.bytesSeen += bytes;
          internals.bytes += bytes;
          internals.isCaptured && this.emit("progress", internals.bytesSeen);
          if (this.push(_chunk)) {
            process.nextTick(_callback);
          } else {
            internals.onReadCallback = () => {
              internals.onReadCallback = null;
              process.nextTick(_callback);
            };
          }
        };
        const transformChunk = (_chunk, _callback) => {
          const chunkSize = Buffer.byteLength(_chunk);
          let chunkRemainder = null;
          let maxChunkSize = readableHighWaterMark;
          let bytesLeft;
          let passed = 0;
          if (maxRate) {
            const now = Date.now();
            if (!internals.ts || (passed = now - internals.ts) >= timeWindow) {
              internals.ts = now;
              bytesLeft = bytesThreshold - internals.bytes;
              internals.bytes = bytesLeft < 0 ? -bytesLeft : 0;
              passed = 0;
            }
            bytesLeft = bytesThreshold - internals.bytes;
          }
          if (maxRate) {
            if (bytesLeft <= 0) {
              return setTimeout(() => {
                _callback(null, _chunk);
              }, timeWindow - passed);
            }
            if (bytesLeft < maxChunkSize) {
              maxChunkSize = bytesLeft;
            }
          }
          if (maxChunkSize && chunkSize > maxChunkSize && chunkSize - maxChunkSize > minChunkSize) {
            chunkRemainder = _chunk.subarray(maxChunkSize);
            _chunk = _chunk.subarray(0, maxChunkSize);
          }
          pushChunk(
            _chunk,
            chunkRemainder ? () => {
              process.nextTick(_callback, null, chunkRemainder);
            } : _callback
          );
        };
        transformChunk(chunk, function transformNextChunk(err, _chunk) {
          if (err) {
            return callback(err);
          }
          if (_chunk) {
            transformChunk(_chunk, transformNextChunk);
          } else {
            callback(null);
          }
        });
      }
    };
    var AxiosTransformStream$1 = AxiosTransformStream;
    var { asyncIterator } = Symbol;
    var readBlob = async function* (blob) {
      if (blob.stream) {
        yield* blob.stream();
      } else if (blob.arrayBuffer) {
        yield await blob.arrayBuffer();
      } else if (blob[asyncIterator]) {
        yield* blob[asyncIterator]();
      } else {
        yield blob;
      }
    };
    var readBlob$1 = readBlob;
    var BOUNDARY_ALPHABET = platform.ALPHABET.ALPHA_DIGIT + "-_";
    var textEncoder = typeof TextEncoder === "function" ? new TextEncoder() : new util__default["default"].TextEncoder();
    var CRLF = "\r\n";
    var CRLF_BYTES = textEncoder.encode(CRLF);
    var CRLF_BYTES_COUNT = 2;
    var FormDataPart = class {
      constructor(name, value) {
        const { escapeName } = this.constructor;
        const isStringValue = utils$1.isString(value);
        let headers = `Content-Disposition: form-data; name="${escapeName(name)}"${!isStringValue && value.name ? `; filename="${escapeName(value.name)}"` : ""}${CRLF}`;
        if (isStringValue) {
          value = textEncoder.encode(String(value).replace(/\r?\n|\r\n?/g, CRLF));
        } else {
          headers += `Content-Type: ${value.type || "application/octet-stream"}${CRLF}`;
        }
        this.headers = textEncoder.encode(headers + CRLF);
        this.contentLength = isStringValue ? value.byteLength : value.size;
        this.size = this.headers.byteLength + this.contentLength + CRLF_BYTES_COUNT;
        this.name = name;
        this.value = value;
      }
      async *encode() {
        yield this.headers;
        const { value } = this;
        if (utils$1.isTypedArray(value)) {
          yield value;
        } else {
          yield* readBlob$1(value);
        }
        yield CRLF_BYTES;
      }
      static escapeName(name) {
        return String(name).replace(
          /[\r\n"]/g,
          (match) => ({
            "\r": "%0D",
            "\n": "%0A",
            '"': "%22"
          })[match]
        );
      }
    };
    var formDataToStream = (form, headersHandler, options) => {
      const {
        tag = "form-data-boundary",
        size = 25,
        boundary = tag + "-" + platform.generateString(size, BOUNDARY_ALPHABET)
      } = options || {};
      if (!utils$1.isFormData(form)) {
        throw TypeError("FormData instance required");
      }
      if (boundary.length < 1 || boundary.length > 70) {
        throw Error("boundary must be 10-70 characters long");
      }
      const boundaryBytes = textEncoder.encode("--" + boundary + CRLF);
      const footerBytes = textEncoder.encode("--" + boundary + "--" + CRLF);
      let contentLength = footerBytes.byteLength;
      const parts = Array.from(form.entries()).map(([name, value]) => {
        const part = new FormDataPart(name, value);
        contentLength += part.size;
        return part;
      });
      contentLength += boundaryBytes.byteLength * parts.length;
      contentLength = utils$1.toFiniteNumber(contentLength);
      const computedHeaders = {
        "Content-Type": `multipart/form-data; boundary=${boundary}`
      };
      if (Number.isFinite(contentLength)) {
        computedHeaders["Content-Length"] = contentLength;
      }
      headersHandler && headersHandler(computedHeaders);
      return stream.Readable.from(
        (async function* () {
          for (const part of parts) {
            yield boundaryBytes;
            yield* part.encode();
          }
          yield footerBytes;
        })()
      );
    };
    var formDataToStream$1 = formDataToStream;
    var ZlibHeaderTransformStream = class extends stream__default["default"].Transform {
      __transform(chunk, encoding, callback) {
        this.push(chunk);
        callback();
      }
      _transform(chunk, encoding, callback) {
        if (chunk.length !== 0) {
          this._transform = this.__transform;
          if (chunk[0] !== 120) {
            const header = Buffer.alloc(2);
            header[0] = 120;
            header[1] = 156;
            this.push(header, encoding);
          }
        }
        this.__transform(chunk, encoding, callback);
      }
    };
    var ZlibHeaderTransformStream$1 = ZlibHeaderTransformStream;
    var callbackify = (fn, reducer) => {
      return utils$1.isAsyncFn(fn) ? function(...args) {
        const cb = args.pop();
        fn.apply(this, args).then((value) => {
          try {
            reducer ? cb(null, ...reducer(value)) : cb(null, value);
          } catch (err) {
            cb(err);
          }
        }, cb);
      } : fn;
    };
    var callbackify$1 = callbackify;
    function speedometer(samplesCount, min) {
      samplesCount = samplesCount || 10;
      const bytes = new Array(samplesCount);
      const timestamps = new Array(samplesCount);
      let head = 0;
      let tail = 0;
      let firstSampleTS;
      min = min !== void 0 ? min : 1e3;
      return function push(chunkLength) {
        const now = Date.now();
        const startedAt = timestamps[tail];
        if (!firstSampleTS) {
          firstSampleTS = now;
        }
        bytes[head] = chunkLength;
        timestamps[head] = now;
        let i = tail;
        let bytesCount = 0;
        while (i !== head) {
          bytesCount += bytes[i++];
          i = i % samplesCount;
        }
        head = (head + 1) % samplesCount;
        if (head === tail) {
          tail = (tail + 1) % samplesCount;
        }
        if (now - firstSampleTS < min) {
          return;
        }
        const passed = startedAt && now - startedAt;
        return passed ? Math.round(bytesCount * 1e3 / passed) : void 0;
      };
    }
    function throttle(fn, freq) {
      let timestamp = 0;
      let threshold = 1e3 / freq;
      let lastArgs;
      let timer;
      const invoke = (args, now = Date.now()) => {
        timestamp = now;
        lastArgs = null;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        fn(...args);
      };
      const throttled = (...args) => {
        const now = Date.now();
        const passed = now - timestamp;
        if (passed >= threshold) {
          invoke(args, now);
        } else {
          lastArgs = args;
          if (!timer) {
            timer = setTimeout(() => {
              timer = null;
              invoke(lastArgs);
            }, threshold - passed);
          }
        }
      };
      const flush = () => lastArgs && invoke(lastArgs);
      return [throttled, flush];
    }
    var progressEventReducer = (listener, isDownloadStream, freq = 3) => {
      let bytesNotified = 0;
      const _speedometer = speedometer(50, 250);
      return throttle((e) => {
        const loaded = e.loaded;
        const total = e.lengthComputable ? e.total : void 0;
        const progressBytes = loaded - bytesNotified;
        const rate = _speedometer(progressBytes);
        const inRange = loaded <= total;
        bytesNotified = loaded;
        const data = {
          loaded,
          total,
          progress: total ? loaded / total : void 0,
          bytes: progressBytes,
          rate: rate ? rate : void 0,
          estimated: rate && total && inRange ? (total - loaded) / rate : void 0,
          event: e,
          lengthComputable: total != null,
          [isDownloadStream ? "download" : "upload"]: true
        };
        listener(data);
      }, freq);
    };
    var progressEventDecorator = (total, throttled) => {
      const lengthComputable = total != null;
      return [
        (loaded) => throttled[0]({
          lengthComputable,
          total,
          loaded
        }),
        throttled[1]
      ];
    };
    var asyncDecorator = (fn) => (...args) => utils$1.asap(() => fn(...args));
    function estimateDataURLDecodedBytes(url2) {
      if (!url2 || typeof url2 !== "string") return 0;
      if (!url2.startsWith("data:")) return 0;
      const comma = url2.indexOf(",");
      if (comma < 0) return 0;
      const meta = url2.slice(5, comma);
      const body = url2.slice(comma + 1);
      const isBase64 = /;base64/i.test(meta);
      if (isBase64) {
        let effectiveLen = body.length;
        const len = body.length;
        for (let i = 0; i < len; i++) {
          if (body.charCodeAt(i) === 37 && i + 2 < len) {
            const a = body.charCodeAt(i + 1);
            const b = body.charCodeAt(i + 2);
            const isHex = (a >= 48 && a <= 57 || a >= 65 && a <= 70 || a >= 97 && a <= 102) && (b >= 48 && b <= 57 || b >= 65 && b <= 70 || b >= 97 && b <= 102);
            if (isHex) {
              effectiveLen -= 2;
              i += 2;
            }
          }
        }
        let pad = 0;
        let idx = len - 1;
        const tailIsPct3D = (j) => j >= 2 && body.charCodeAt(j - 2) === 37 && // '%'
        body.charCodeAt(j - 1) === 51 && // '3'
        (body.charCodeAt(j) === 68 || body.charCodeAt(j) === 100);
        if (idx >= 0) {
          if (body.charCodeAt(idx) === 61) {
            pad++;
            idx--;
          } else if (tailIsPct3D(idx)) {
            pad++;
            idx -= 3;
          }
        }
        if (pad === 1 && idx >= 0) {
          if (body.charCodeAt(idx) === 61) {
            pad++;
          } else if (tailIsPct3D(idx)) {
            pad++;
          }
        }
        const groups = Math.floor(effectiveLen / 4);
        const bytes = groups * 3 - (pad || 0);
        return bytes > 0 ? bytes : 0;
      }
      return Buffer.byteLength(body, "utf8");
    }
    var zlibOptions = {
      flush: zlib__default["default"].constants.Z_SYNC_FLUSH,
      finishFlush: zlib__default["default"].constants.Z_SYNC_FLUSH
    };
    var brotliOptions = {
      flush: zlib__default["default"].constants.BROTLI_OPERATION_FLUSH,
      finishFlush: zlib__default["default"].constants.BROTLI_OPERATION_FLUSH
    };
    var isBrotliSupported = utils$1.isFunction(zlib__default["default"].createBrotliDecompress);
    var { http: httpFollow, https: httpsFollow } = followRedirects__default["default"];
    var isHttps = /https:?/;
    var supportedProtocols = platform.protocols.map((protocol) => {
      return protocol + ":";
    });
    var flushOnFinish = (stream2, [throttled, flush]) => {
      stream2.on("end", flush).on("error", flush);
      return throttled;
    };
    var Http2Sessions = class {
      constructor() {
        this.sessions = /* @__PURE__ */ Object.create(null);
      }
      getSession(authority, options) {
        options = Object.assign(
          {
            sessionTimeout: 1e3
          },
          options
        );
        let authoritySessions = this.sessions[authority];
        if (authoritySessions) {
          let len = authoritySessions.length;
          for (let i = 0; i < len; i++) {
            const [sessionHandle, sessionOptions] = authoritySessions[i];
            if (!sessionHandle.destroyed && !sessionHandle.closed && util__default["default"].isDeepStrictEqual(sessionOptions, options)) {
              return sessionHandle;
            }
          }
        }
        const session = http2__default["default"].connect(authority, options);
        let removed;
        const removeSession = () => {
          if (removed) {
            return;
          }
          removed = true;
          let entries = authoritySessions, len = entries.length, i = len;
          while (i--) {
            if (entries[i][0] === session) {
              if (len === 1) {
                delete this.sessions[authority];
              } else {
                entries.splice(i, 1);
              }
              return;
            }
          }
        };
        const originalRequestFn = session.request;
        const { sessionTimeout } = options;
        if (sessionTimeout != null) {
          let timer;
          let streamsCount = 0;
          session.request = function() {
            const stream2 = originalRequestFn.apply(this, arguments);
            streamsCount++;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            stream2.once("close", () => {
              if (!--streamsCount) {
                timer = setTimeout(() => {
                  timer = null;
                  removeSession();
                }, sessionTimeout);
              }
            });
            return stream2;
          };
        }
        session.once("close", removeSession);
        let entry = [session, options];
        authoritySessions ? authoritySessions.push(entry) : authoritySessions = this.sessions[authority] = [entry];
        return session;
      }
    };
    var http2Sessions = new Http2Sessions();
    function dispatchBeforeRedirect(options, responseDetails) {
      if (options.beforeRedirects.proxy) {
        options.beforeRedirects.proxy(options);
      }
      if (options.beforeRedirects.config) {
        options.beforeRedirects.config(options, responseDetails);
      }
    }
    function setProxy(options, configProxy, location) {
      let proxy = configProxy;
      if (!proxy && proxy !== false) {
        const proxyUrl = proxyFromEnv__default["default"].getProxyForUrl(location);
        if (proxyUrl) {
          proxy = new URL(proxyUrl);
        }
      }
      if (proxy) {
        if (proxy.username) {
          proxy.auth = (proxy.username || "") + ":" + (proxy.password || "");
        }
        if (proxy.auth) {
          const validProxyAuth = Boolean(proxy.auth.username || proxy.auth.password);
          if (validProxyAuth) {
            proxy.auth = (proxy.auth.username || "") + ":" + (proxy.auth.password || "");
          } else if (typeof proxy.auth === "object") {
            throw new AxiosError$1("Invalid proxy authorization", AxiosError$1.ERR_BAD_OPTION, { proxy });
          }
          const base64 = Buffer.from(proxy.auth, "utf8").toString("base64");
          options.headers["Proxy-Authorization"] = "Basic " + base64;
        }
        options.headers.host = options.hostname + (options.port ? ":" + options.port : "");
        const proxyHost = proxy.hostname || proxy.host;
        options.hostname = proxyHost;
        options.host = proxyHost;
        options.port = proxy.port;
        options.path = location;
        if (proxy.protocol) {
          options.protocol = proxy.protocol.includes(":") ? proxy.protocol : `${proxy.protocol}:`;
        }
      }
      options.beforeRedirects.proxy = function beforeRedirect(redirectOptions) {
        setProxy(redirectOptions, configProxy, redirectOptions.href);
      };
    }
    var isHttpAdapterSupported = typeof process !== "undefined" && utils$1.kindOf(process) === "process";
    var wrapAsync = (asyncExecutor) => {
      return new Promise((resolve, reject) => {
        let onDone;
        let isDone;
        const done = (value, isRejected) => {
          if (isDone) return;
          isDone = true;
          onDone && onDone(value, isRejected);
        };
        const _resolve = (value) => {
          done(value);
          resolve(value);
        };
        const _reject = (reason) => {
          done(reason, true);
          reject(reason);
        };
        asyncExecutor(_resolve, _reject, (onDoneHandler) => onDone = onDoneHandler).catch(_reject);
      });
    };
    var resolveFamily = ({ address, family }) => {
      if (!utils$1.isString(address)) {
        throw TypeError("address must be a string");
      }
      return {
        address,
        family: family || (address.indexOf(".") < 0 ? 6 : 4)
      };
    };
    var buildAddressEntry = (address, family) => resolveFamily(utils$1.isObject(address) ? address : { address, family });
    var http2Transport = {
      request(options, cb) {
        const authority = options.protocol + "//" + options.hostname + ":" + (options.port || (options.protocol === "https:" ? 443 : 80));
        const { http2Options, headers } = options;
        const session = http2Sessions.getSession(authority, http2Options);
        const { HTTP2_HEADER_SCHEME, HTTP2_HEADER_METHOD, HTTP2_HEADER_PATH, HTTP2_HEADER_STATUS } = http2__default["default"].constants;
        const http2Headers = {
          [HTTP2_HEADER_SCHEME]: options.protocol.replace(":", ""),
          [HTTP2_HEADER_METHOD]: options.method,
          [HTTP2_HEADER_PATH]: options.path
        };
        utils$1.forEach(headers, (header, name) => {
          name.charAt(0) !== ":" && (http2Headers[name] = header);
        });
        const req = session.request(http2Headers);
        req.once("response", (responseHeaders) => {
          const response = req;
          responseHeaders = Object.assign({}, responseHeaders);
          const status = responseHeaders[HTTP2_HEADER_STATUS];
          delete responseHeaders[HTTP2_HEADER_STATUS];
          response.headers = responseHeaders;
          response.statusCode = +status;
          cb(response);
        });
        return req;
      }
    };
    var httpAdapter = isHttpAdapterSupported && function httpAdapter2(config) {
      return wrapAsync(async function dispatchHttpRequest(resolve, reject, onDone) {
        let { data, lookup, family, httpVersion = 1, http2Options } = config;
        const { responseType, responseEncoding } = config;
        const method = config.method.toUpperCase();
        let isDone;
        let rejected = false;
        let req;
        httpVersion = +httpVersion;
        if (Number.isNaN(httpVersion)) {
          throw TypeError(`Invalid protocol version: '${config.httpVersion}' is not a number`);
        }
        if (httpVersion !== 1 && httpVersion !== 2) {
          throw TypeError(`Unsupported protocol version '${httpVersion}'`);
        }
        const isHttp2 = httpVersion === 2;
        if (lookup) {
          const _lookup = callbackify$1(lookup, (value) => utils$1.isArray(value) ? value : [value]);
          lookup = (hostname, opt, cb) => {
            _lookup(hostname, opt, (err, arg0, arg1) => {
              if (err) {
                return cb(err);
              }
              const addresses = utils$1.isArray(arg0) ? arg0.map((addr) => buildAddressEntry(addr)) : [buildAddressEntry(arg0, arg1)];
              opt.all ? cb(err, addresses) : cb(err, addresses[0].address, addresses[0].family);
            });
          };
        }
        const abortEmitter = new events.EventEmitter();
        function abort(reason) {
          try {
            abortEmitter.emit(
              "abort",
              !reason || reason.type ? new CanceledError$1(null, config, req) : reason
            );
          } catch (err) {
            console.warn("emit error", err);
          }
        }
        abortEmitter.once("abort", reject);
        const onFinished = () => {
          if (config.cancelToken) {
            config.cancelToken.unsubscribe(abort);
          }
          if (config.signal) {
            config.signal.removeEventListener("abort", abort);
          }
          abortEmitter.removeAllListeners();
        };
        if (config.cancelToken || config.signal) {
          config.cancelToken && config.cancelToken.subscribe(abort);
          if (config.signal) {
            config.signal.aborted ? abort() : config.signal.addEventListener("abort", abort);
          }
        }
        onDone((response, isRejected) => {
          isDone = true;
          if (isRejected) {
            rejected = true;
            onFinished();
            return;
          }
          const { data: data2 } = response;
          if (data2 instanceof stream__default["default"].Readable || data2 instanceof stream__default["default"].Duplex) {
            const offListeners = stream__default["default"].finished(data2, () => {
              offListeners();
              onFinished();
            });
          } else {
            onFinished();
          }
        });
        const fullPath = buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls);
        const parsed = new URL(fullPath, platform.hasBrowserEnv ? platform.origin : void 0);
        const protocol = parsed.protocol || supportedProtocols[0];
        if (protocol === "data:") {
          if (config.maxContentLength > -1) {
            const dataUrl = String(config.url || fullPath || "");
            const estimated = estimateDataURLDecodedBytes(dataUrl);
            if (estimated > config.maxContentLength) {
              return reject(
                new AxiosError$1(
                  "maxContentLength size of " + config.maxContentLength + " exceeded",
                  AxiosError$1.ERR_BAD_RESPONSE,
                  config
                )
              );
            }
          }
          let convertedData;
          if (method !== "GET") {
            return settle(resolve, reject, {
              status: 405,
              statusText: "method not allowed",
              headers: {},
              config
            });
          }
          try {
            convertedData = fromDataURI(config.url, responseType === "blob", {
              Blob: config.env && config.env.Blob
            });
          } catch (err) {
            throw AxiosError$1.from(err, AxiosError$1.ERR_BAD_REQUEST, config);
          }
          if (responseType === "text") {
            convertedData = convertedData.toString(responseEncoding);
            if (!responseEncoding || responseEncoding === "utf8") {
              convertedData = utils$1.stripBOM(convertedData);
            }
          } else if (responseType === "stream") {
            convertedData = stream__default["default"].Readable.from(convertedData);
          }
          return settle(resolve, reject, {
            data: convertedData,
            status: 200,
            statusText: "OK",
            headers: new AxiosHeaders$1(),
            config
          });
        }
        if (supportedProtocols.indexOf(protocol) === -1) {
          return reject(
            new AxiosError$1("Unsupported protocol " + protocol, AxiosError$1.ERR_BAD_REQUEST, config)
          );
        }
        const headers = AxiosHeaders$1.from(config.headers).normalize();
        headers.set("User-Agent", "axios/" + VERSION, false);
        const { onUploadProgress, onDownloadProgress } = config;
        const maxRate = config.maxRate;
        let maxUploadRate = void 0;
        let maxDownloadRate = void 0;
        if (utils$1.isSpecCompliantForm(data)) {
          const userBoundary = headers.getContentType(/boundary=([-_\w\d]{10,70})/i);
          data = formDataToStream$1(
            data,
            (formHeaders) => {
              headers.set(formHeaders);
            },
            {
              tag: `axios-${VERSION}-boundary`,
              boundary: userBoundary && userBoundary[1] || void 0
            }
          );
        } else if (utils$1.isFormData(data) && utils$1.isFunction(data.getHeaders)) {
          headers.set(data.getHeaders());
          if (!headers.hasContentLength()) {
            try {
              const knownLength = await util__default["default"].promisify(data.getLength).call(data);
              Number.isFinite(knownLength) && knownLength >= 0 && headers.setContentLength(knownLength);
            } catch (e) {
            }
          }
        } else if (utils$1.isBlob(data) || utils$1.isFile(data)) {
          data.size && headers.setContentType(data.type || "application/octet-stream");
          headers.setContentLength(data.size || 0);
          data = stream__default["default"].Readable.from(readBlob$1(data));
        } else if (data && !utils$1.isStream(data)) {
          if (Buffer.isBuffer(data)) ;
          else if (utils$1.isArrayBuffer(data)) {
            data = Buffer.from(new Uint8Array(data));
          } else if (utils$1.isString(data)) {
            data = Buffer.from(data, "utf-8");
          } else {
            return reject(
              new AxiosError$1(
                "Data after transformation must be a string, an ArrayBuffer, a Buffer, or a Stream",
                AxiosError$1.ERR_BAD_REQUEST,
                config
              )
            );
          }
          headers.setContentLength(data.length, false);
          if (config.maxBodyLength > -1 && data.length > config.maxBodyLength) {
            return reject(
              new AxiosError$1(
                "Request body larger than maxBodyLength limit",
                AxiosError$1.ERR_BAD_REQUEST,
                config
              )
            );
          }
        }
        const contentLength = utils$1.toFiniteNumber(headers.getContentLength());
        if (utils$1.isArray(maxRate)) {
          maxUploadRate = maxRate[0];
          maxDownloadRate = maxRate[1];
        } else {
          maxUploadRate = maxDownloadRate = maxRate;
        }
        if (data && (onUploadProgress || maxUploadRate)) {
          if (!utils$1.isStream(data)) {
            data = stream__default["default"].Readable.from(data, { objectMode: false });
          }
          data = stream__default["default"].pipeline(
            [
              data,
              new AxiosTransformStream$1({
                maxRate: utils$1.toFiniteNumber(maxUploadRate)
              })
            ],
            utils$1.noop
          );
          onUploadProgress && data.on(
            "progress",
            flushOnFinish(
              data,
              progressEventDecorator(
                contentLength,
                progressEventReducer(asyncDecorator(onUploadProgress), false, 3)
              )
            )
          );
        }
        let auth = void 0;
        if (config.auth) {
          const username = config.auth.username || "";
          const password = config.auth.password || "";
          auth = username + ":" + password;
        }
        if (!auth && parsed.username) {
          const urlUsername = parsed.username;
          const urlPassword = parsed.password;
          auth = urlUsername + ":" + urlPassword;
        }
        auth && headers.delete("authorization");
        let path;
        try {
          path = buildURL(
            parsed.pathname + parsed.search,
            config.params,
            config.paramsSerializer
          ).replace(/^\?/, "");
        } catch (err) {
          const customErr = new Error(err.message);
          customErr.config = config;
          customErr.url = config.url;
          customErr.exists = true;
          return reject(customErr);
        }
        headers.set(
          "Accept-Encoding",
          "gzip, compress, deflate" + (isBrotliSupported ? ", br" : ""),
          false
        );
        const options = {
          path,
          method,
          headers: headers.toJSON(),
          agents: { http: config.httpAgent, https: config.httpsAgent },
          auth,
          protocol,
          family,
          beforeRedirect: dispatchBeforeRedirect,
          beforeRedirects: {},
          http2Options
        };
        !utils$1.isUndefined(lookup) && (options.lookup = lookup);
        if (config.socketPath) {
          options.socketPath = config.socketPath;
        } else {
          options.hostname = parsed.hostname.startsWith("[") ? parsed.hostname.slice(1, -1) : parsed.hostname;
          options.port = parsed.port;
          setProxy(
            options,
            config.proxy,
            protocol + "//" + parsed.hostname + (parsed.port ? ":" + parsed.port : "") + options.path
          );
        }
        let transport;
        const isHttpsRequest = isHttps.test(options.protocol);
        options.agent = isHttpsRequest ? config.httpsAgent : config.httpAgent;
        if (isHttp2) {
          transport = http2Transport;
        } else {
          if (config.transport) {
            transport = config.transport;
          } else if (config.maxRedirects === 0) {
            transport = isHttpsRequest ? https__default["default"] : http__default["default"];
          } else {
            if (config.maxRedirects) {
              options.maxRedirects = config.maxRedirects;
            }
            if (config.beforeRedirect) {
              options.beforeRedirects.config = config.beforeRedirect;
            }
            transport = isHttpsRequest ? httpsFollow : httpFollow;
          }
        }
        if (config.maxBodyLength > -1) {
          options.maxBodyLength = config.maxBodyLength;
        } else {
          options.maxBodyLength = Infinity;
        }
        if (config.insecureHTTPParser) {
          options.insecureHTTPParser = config.insecureHTTPParser;
        }
        req = transport.request(options, function handleResponse(res) {
          if (req.destroyed) return;
          const streams = [res];
          const responseLength = utils$1.toFiniteNumber(res.headers["content-length"]);
          if (onDownloadProgress || maxDownloadRate) {
            const transformStream = new AxiosTransformStream$1({
              maxRate: utils$1.toFiniteNumber(maxDownloadRate)
            });
            onDownloadProgress && transformStream.on(
              "progress",
              flushOnFinish(
                transformStream,
                progressEventDecorator(
                  responseLength,
                  progressEventReducer(asyncDecorator(onDownloadProgress), true, 3)
                )
              )
            );
            streams.push(transformStream);
          }
          let responseStream = res;
          const lastRequest = res.req || req;
          if (config.decompress !== false && res.headers["content-encoding"]) {
            if (method === "HEAD" || res.statusCode === 204) {
              delete res.headers["content-encoding"];
            }
            switch ((res.headers["content-encoding"] || "").toLowerCase()) {
              /*eslint default-case:0*/
              case "gzip":
              case "x-gzip":
              case "compress":
              case "x-compress":
                streams.push(zlib__default["default"].createUnzip(zlibOptions));
                delete res.headers["content-encoding"];
                break;
              case "deflate":
                streams.push(new ZlibHeaderTransformStream$1());
                streams.push(zlib__default["default"].createUnzip(zlibOptions));
                delete res.headers["content-encoding"];
                break;
              case "br":
                if (isBrotliSupported) {
                  streams.push(zlib__default["default"].createBrotliDecompress(brotliOptions));
                  delete res.headers["content-encoding"];
                }
            }
          }
          responseStream = streams.length > 1 ? stream__default["default"].pipeline(streams, utils$1.noop) : streams[0];
          const response = {
            status: res.statusCode,
            statusText: res.statusMessage,
            headers: new AxiosHeaders$1(res.headers),
            config,
            request: lastRequest
          };
          if (responseType === "stream") {
            response.data = responseStream;
            settle(resolve, reject, response);
          } else {
            const responseBuffer = [];
            let totalResponseBytes = 0;
            responseStream.on("data", function handleStreamData(chunk) {
              responseBuffer.push(chunk);
              totalResponseBytes += chunk.length;
              if (config.maxContentLength > -1 && totalResponseBytes > config.maxContentLength) {
                rejected = true;
                responseStream.destroy();
                abort(
                  new AxiosError$1(
                    "maxContentLength size of " + config.maxContentLength + " exceeded",
                    AxiosError$1.ERR_BAD_RESPONSE,
                    config,
                    lastRequest
                  )
                );
              }
            });
            responseStream.on("aborted", function handlerStreamAborted() {
              if (rejected) {
                return;
              }
              const err = new AxiosError$1(
                "stream has been aborted",
                AxiosError$1.ERR_BAD_RESPONSE,
                config,
                lastRequest
              );
              responseStream.destroy(err);
              reject(err);
            });
            responseStream.on("error", function handleStreamError(err) {
              if (req.destroyed) return;
              reject(AxiosError$1.from(err, null, config, lastRequest));
            });
            responseStream.on("end", function handleStreamEnd() {
              try {
                let responseData = responseBuffer.length === 1 ? responseBuffer[0] : Buffer.concat(responseBuffer);
                if (responseType !== "arraybuffer") {
                  responseData = responseData.toString(responseEncoding);
                  if (!responseEncoding || responseEncoding === "utf8") {
                    responseData = utils$1.stripBOM(responseData);
                  }
                }
                response.data = responseData;
              } catch (err) {
                return reject(AxiosError$1.from(err, null, config, response.request, response));
              }
              settle(resolve, reject, response);
            });
          }
          abortEmitter.once("abort", (err) => {
            if (!responseStream.destroyed) {
              responseStream.emit("error", err);
              responseStream.destroy();
            }
          });
        });
        abortEmitter.once("abort", (err) => {
          if (req.close) {
            req.close();
          } else {
            req.destroy(err);
          }
        });
        req.on("error", function handleRequestError(err) {
          reject(AxiosError$1.from(err, null, config, req));
        });
        req.on("socket", function handleRequestSocket(socket) {
          socket.setKeepAlive(true, 1e3 * 60);
        });
        if (config.timeout) {
          const timeout = parseInt(config.timeout, 10);
          if (Number.isNaN(timeout)) {
            abort(
              new AxiosError$1(
                "error trying to parse `config.timeout` to int",
                AxiosError$1.ERR_BAD_OPTION_VALUE,
                config,
                req
              )
            );
            return;
          }
          req.setTimeout(timeout, function handleRequestTimeout() {
            if (isDone) return;
            let timeoutErrorMessage = config.timeout ? "timeout of " + config.timeout + "ms exceeded" : "timeout exceeded";
            const transitional = config.transitional || transitionalDefaults;
            if (config.timeoutErrorMessage) {
              timeoutErrorMessage = config.timeoutErrorMessage;
            }
            abort(
              new AxiosError$1(
                timeoutErrorMessage,
                transitional.clarifyTimeoutError ? AxiosError$1.ETIMEDOUT : AxiosError$1.ECONNABORTED,
                config,
                req
              )
            );
          });
        } else {
          req.setTimeout(0);
        }
        if (utils$1.isStream(data)) {
          let ended = false;
          let errored = false;
          data.on("end", () => {
            ended = true;
          });
          data.once("error", (err) => {
            errored = true;
            req.destroy(err);
          });
          data.on("close", () => {
            if (!ended && !errored) {
              abort(new CanceledError$1("Request stream has been aborted", config, req));
            }
          });
          data.pipe(req);
        } else {
          data && req.write(data);
          req.end();
        }
      });
    };
    var isURLSameOrigin = platform.hasStandardBrowserEnv ? /* @__PURE__ */ ((origin2, isMSIE) => (url2) => {
      url2 = new URL(url2, platform.origin);
      return origin2.protocol === url2.protocol && origin2.host === url2.host && (isMSIE || origin2.port === url2.port);
    })(
      new URL(platform.origin),
      platform.navigator && /(msie|trident)/i.test(platform.navigator.userAgent)
    ) : () => true;
    var cookies = platform.hasStandardBrowserEnv ? (
      // Standard browser envs support document.cookie
      {
        write(name, value, expires, path, domain, secure, sameSite) {
          if (typeof document === "undefined") return;
          const cookie = [`${name}=${encodeURIComponent(value)}`];
          if (utils$1.isNumber(expires)) {
            cookie.push(`expires=${new Date(expires).toUTCString()}`);
          }
          if (utils$1.isString(path)) {
            cookie.push(`path=${path}`);
          }
          if (utils$1.isString(domain)) {
            cookie.push(`domain=${domain}`);
          }
          if (secure === true) {
            cookie.push("secure");
          }
          if (utils$1.isString(sameSite)) {
            cookie.push(`SameSite=${sameSite}`);
          }
          document.cookie = cookie.join("; ");
        },
        read(name) {
          if (typeof document === "undefined") return null;
          const match = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
          return match ? decodeURIComponent(match[1]) : null;
        },
        remove(name) {
          this.write(name, "", Date.now() - 864e5, "/");
        }
      }
    ) : (
      // Non-standard browser env (web workers, react-native) lack needed support.
      {
        write() {
        },
        read() {
          return null;
        },
        remove() {
        }
      }
    );
    var headersToObject = (thing) => thing instanceof AxiosHeaders$1 ? { ...thing } : thing;
    function mergeConfig(config1, config2) {
      config2 = config2 || {};
      const config = {};
      function getMergedValue(target, source, prop, caseless) {
        if (utils$1.isPlainObject(target) && utils$1.isPlainObject(source)) {
          return utils$1.merge.call({ caseless }, target, source);
        } else if (utils$1.isPlainObject(source)) {
          return utils$1.merge({}, source);
        } else if (utils$1.isArray(source)) {
          return source.slice();
        }
        return source;
      }
      function mergeDeepProperties(a, b, prop, caseless) {
        if (!utils$1.isUndefined(b)) {
          return getMergedValue(a, b, prop, caseless);
        } else if (!utils$1.isUndefined(a)) {
          return getMergedValue(void 0, a, prop, caseless);
        }
      }
      function valueFromConfig2(a, b) {
        if (!utils$1.isUndefined(b)) {
          return getMergedValue(void 0, b);
        }
      }
      function defaultToConfig2(a, b) {
        if (!utils$1.isUndefined(b)) {
          return getMergedValue(void 0, b);
        } else if (!utils$1.isUndefined(a)) {
          return getMergedValue(void 0, a);
        }
      }
      function mergeDirectKeys(a, b, prop) {
        if (prop in config2) {
          return getMergedValue(a, b);
        } else if (prop in config1) {
          return getMergedValue(void 0, a);
        }
      }
      const mergeMap = {
        url: valueFromConfig2,
        method: valueFromConfig2,
        data: valueFromConfig2,
        baseURL: defaultToConfig2,
        transformRequest: defaultToConfig2,
        transformResponse: defaultToConfig2,
        paramsSerializer: defaultToConfig2,
        timeout: defaultToConfig2,
        timeoutMessage: defaultToConfig2,
        withCredentials: defaultToConfig2,
        withXSRFToken: defaultToConfig2,
        adapter: defaultToConfig2,
        responseType: defaultToConfig2,
        xsrfCookieName: defaultToConfig2,
        xsrfHeaderName: defaultToConfig2,
        onUploadProgress: defaultToConfig2,
        onDownloadProgress: defaultToConfig2,
        decompress: defaultToConfig2,
        maxContentLength: defaultToConfig2,
        maxBodyLength: defaultToConfig2,
        beforeRedirect: defaultToConfig2,
        transport: defaultToConfig2,
        httpAgent: defaultToConfig2,
        httpsAgent: defaultToConfig2,
        cancelToken: defaultToConfig2,
        socketPath: defaultToConfig2,
        responseEncoding: defaultToConfig2,
        validateStatus: mergeDirectKeys,
        headers: (a, b, prop) => mergeDeepProperties(headersToObject(a), headersToObject(b), prop, true)
      };
      utils$1.forEach(Object.keys({ ...config1, ...config2 }), function computeConfigValue(prop) {
        if (prop === "__proto__" || prop === "constructor" || prop === "prototype") return;
        const merge2 = utils$1.hasOwnProp(mergeMap, prop) ? mergeMap[prop] : mergeDeepProperties;
        const configValue = merge2(config1[prop], config2[prop], prop);
        utils$1.isUndefined(configValue) && merge2 !== mergeDirectKeys || (config[prop] = configValue);
      });
      return config;
    }
    var resolveConfig = (config) => {
      const newConfig = mergeConfig({}, config);
      let { data, withXSRFToken, xsrfHeaderName, xsrfCookieName, headers, auth } = newConfig;
      newConfig.headers = headers = AxiosHeaders$1.from(headers);
      newConfig.url = buildURL(
        buildFullPath(newConfig.baseURL, newConfig.url, newConfig.allowAbsoluteUrls),
        config.params,
        config.paramsSerializer
      );
      if (auth) {
        headers.set(
          "Authorization",
          "Basic " + btoa(
            (auth.username || "") + ":" + (auth.password ? unescape(encodeURIComponent(auth.password)) : "")
          )
        );
      }
      if (utils$1.isFormData(data)) {
        if (platform.hasStandardBrowserEnv || platform.hasStandardBrowserWebWorkerEnv) {
          headers.setContentType(void 0);
        } else if (utils$1.isFunction(data.getHeaders)) {
          const formHeaders = data.getHeaders();
          const allowedHeaders = ["content-type", "content-length"];
          Object.entries(formHeaders).forEach(([key, val]) => {
            if (allowedHeaders.includes(key.toLowerCase())) {
              headers.set(key, val);
            }
          });
        }
      }
      if (platform.hasStandardBrowserEnv) {
        withXSRFToken && utils$1.isFunction(withXSRFToken) && (withXSRFToken = withXSRFToken(newConfig));
        if (withXSRFToken || withXSRFToken !== false && isURLSameOrigin(newConfig.url)) {
          const xsrfValue = xsrfHeaderName && xsrfCookieName && cookies.read(xsrfCookieName);
          if (xsrfValue) {
            headers.set(xsrfHeaderName, xsrfValue);
          }
        }
      }
      return newConfig;
    };
    var isXHRAdapterSupported = typeof XMLHttpRequest !== "undefined";
    var xhrAdapter = isXHRAdapterSupported && function(config) {
      return new Promise(function dispatchXhrRequest(resolve, reject) {
        const _config = resolveConfig(config);
        let requestData = _config.data;
        const requestHeaders = AxiosHeaders$1.from(_config.headers).normalize();
        let { responseType, onUploadProgress, onDownloadProgress } = _config;
        let onCanceled;
        let uploadThrottled, downloadThrottled;
        let flushUpload, flushDownload;
        function done() {
          flushUpload && flushUpload();
          flushDownload && flushDownload();
          _config.cancelToken && _config.cancelToken.unsubscribe(onCanceled);
          _config.signal && _config.signal.removeEventListener("abort", onCanceled);
        }
        let request = new XMLHttpRequest();
        request.open(_config.method.toUpperCase(), _config.url, true);
        request.timeout = _config.timeout;
        function onloadend() {
          if (!request) {
            return;
          }
          const responseHeaders = AxiosHeaders$1.from(
            "getAllResponseHeaders" in request && request.getAllResponseHeaders()
          );
          const responseData = !responseType || responseType === "text" || responseType === "json" ? request.responseText : request.response;
          const response = {
            data: responseData,
            status: request.status,
            statusText: request.statusText,
            headers: responseHeaders,
            config,
            request
          };
          settle(
            function _resolve(value) {
              resolve(value);
              done();
            },
            function _reject(err) {
              reject(err);
              done();
            },
            response
          );
          request = null;
        }
        if ("onloadend" in request) {
          request.onloadend = onloadend;
        } else {
          request.onreadystatechange = function handleLoad() {
            if (!request || request.readyState !== 4) {
              return;
            }
            if (request.status === 0 && !(request.responseURL && request.responseURL.indexOf("file:") === 0)) {
              return;
            }
            setTimeout(onloadend);
          };
        }
        request.onabort = function handleAbort() {
          if (!request) {
            return;
          }
          reject(new AxiosError$1("Request aborted", AxiosError$1.ECONNABORTED, config, request));
          request = null;
        };
        request.onerror = function handleError(event) {
          const msg = event && event.message ? event.message : "Network Error";
          const err = new AxiosError$1(msg, AxiosError$1.ERR_NETWORK, config, request);
          err.event = event || null;
          reject(err);
          request = null;
        };
        request.ontimeout = function handleTimeout() {
          let timeoutErrorMessage = _config.timeout ? "timeout of " + _config.timeout + "ms exceeded" : "timeout exceeded";
          const transitional = _config.transitional || transitionalDefaults;
          if (_config.timeoutErrorMessage) {
            timeoutErrorMessage = _config.timeoutErrorMessage;
          }
          reject(
            new AxiosError$1(
              timeoutErrorMessage,
              transitional.clarifyTimeoutError ? AxiosError$1.ETIMEDOUT : AxiosError$1.ECONNABORTED,
              config,
              request
            )
          );
          request = null;
        };
        requestData === void 0 && requestHeaders.setContentType(null);
        if ("setRequestHeader" in request) {
          utils$1.forEach(requestHeaders.toJSON(), function setRequestHeader(val, key) {
            request.setRequestHeader(key, val);
          });
        }
        if (!utils$1.isUndefined(_config.withCredentials)) {
          request.withCredentials = !!_config.withCredentials;
        }
        if (responseType && responseType !== "json") {
          request.responseType = _config.responseType;
        }
        if (onDownloadProgress) {
          [downloadThrottled, flushDownload] = progressEventReducer(onDownloadProgress, true);
          request.addEventListener("progress", downloadThrottled);
        }
        if (onUploadProgress && request.upload) {
          [uploadThrottled, flushUpload] = progressEventReducer(onUploadProgress);
          request.upload.addEventListener("progress", uploadThrottled);
          request.upload.addEventListener("loadend", flushUpload);
        }
        if (_config.cancelToken || _config.signal) {
          onCanceled = (cancel) => {
            if (!request) {
              return;
            }
            reject(!cancel || cancel.type ? new CanceledError$1(null, config, request) : cancel);
            request.abort();
            request = null;
          };
          _config.cancelToken && _config.cancelToken.subscribe(onCanceled);
          if (_config.signal) {
            _config.signal.aborted ? onCanceled() : _config.signal.addEventListener("abort", onCanceled);
          }
        }
        const protocol = parseProtocol(_config.url);
        if (protocol && platform.protocols.indexOf(protocol) === -1) {
          reject(
            new AxiosError$1(
              "Unsupported protocol " + protocol + ":",
              AxiosError$1.ERR_BAD_REQUEST,
              config
            )
          );
          return;
        }
        request.send(requestData || null);
      });
    };
    var composeSignals = (signals, timeout) => {
      const { length } = signals = signals ? signals.filter(Boolean) : [];
      if (timeout || length) {
        let controller = new AbortController();
        let aborted;
        const onabort = function(reason) {
          if (!aborted) {
            aborted = true;
            unsubscribe();
            const err = reason instanceof Error ? reason : this.reason;
            controller.abort(
              err instanceof AxiosError$1 ? err : new CanceledError$1(err instanceof Error ? err.message : err)
            );
          }
        };
        let timer = timeout && setTimeout(() => {
          timer = null;
          onabort(new AxiosError$1(`timeout of ${timeout}ms exceeded`, AxiosError$1.ETIMEDOUT));
        }, timeout);
        const unsubscribe = () => {
          if (signals) {
            timer && clearTimeout(timer);
            timer = null;
            signals.forEach((signal2) => {
              signal2.unsubscribe ? signal2.unsubscribe(onabort) : signal2.removeEventListener("abort", onabort);
            });
            signals = null;
          }
        };
        signals.forEach((signal2) => signal2.addEventListener("abort", onabort));
        const { signal } = controller;
        signal.unsubscribe = () => utils$1.asap(unsubscribe);
        return signal;
      }
    };
    var composeSignals$1 = composeSignals;
    var streamChunk = function* (chunk, chunkSize) {
      let len = chunk.byteLength;
      if (!chunkSize || len < chunkSize) {
        yield chunk;
        return;
      }
      let pos = 0;
      let end;
      while (pos < len) {
        end = pos + chunkSize;
        yield chunk.slice(pos, end);
        pos = end;
      }
    };
    var readBytes = async function* (iterable, chunkSize) {
      for await (const chunk of readStream(iterable)) {
        yield* streamChunk(chunk, chunkSize);
      }
    };
    var readStream = async function* (stream2) {
      if (stream2[Symbol.asyncIterator]) {
        yield* stream2;
        return;
      }
      const reader = stream2.getReader();
      try {
        for (; ; ) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          yield value;
        }
      } finally {
        await reader.cancel();
      }
    };
    var trackStream = (stream2, chunkSize, onProgress, onFinish) => {
      const iterator2 = readBytes(stream2, chunkSize);
      let bytes = 0;
      let done;
      let _onFinish = (e) => {
        if (!done) {
          done = true;
          onFinish && onFinish(e);
        }
      };
      return new ReadableStream(
        {
          async pull(controller) {
            try {
              const { done: done2, value } = await iterator2.next();
              if (done2) {
                _onFinish();
                controller.close();
                return;
              }
              let len = value.byteLength;
              if (onProgress) {
                let loadedBytes = bytes += len;
                onProgress(loadedBytes);
              }
              controller.enqueue(new Uint8Array(value));
            } catch (err) {
              _onFinish(err);
              throw err;
            }
          },
          cancel(reason) {
            _onFinish(reason);
            return iterator2.return();
          }
        },
        {
          highWaterMark: 2
        }
      );
    };
    var DEFAULT_CHUNK_SIZE = 64 * 1024;
    var { isFunction } = utils$1;
    var globalFetchAPI = (({ Request, Response }) => ({
      Request,
      Response
    }))(utils$1.global);
    var { ReadableStream: ReadableStream$1, TextEncoder: TextEncoder$1 } = utils$1.global;
    var test = (fn, ...args) => {
      try {
        return !!fn(...args);
      } catch (e) {
        return false;
      }
    };
    var factory = (env) => {
      env = utils$1.merge.call(
        {
          skipUndefined: true
        },
        globalFetchAPI,
        env
      );
      const { fetch: envFetch, Request, Response } = env;
      const isFetchSupported = envFetch ? isFunction(envFetch) : typeof fetch === "function";
      const isRequestSupported = isFunction(Request);
      const isResponseSupported = isFunction(Response);
      if (!isFetchSupported) {
        return false;
      }
      const isReadableStreamSupported = isFetchSupported && isFunction(ReadableStream$1);
      const encodeText = isFetchSupported && (typeof TextEncoder$1 === "function" ? /* @__PURE__ */ ((encoder) => (str) => encoder.encode(str))(new TextEncoder$1()) : async (str) => new Uint8Array(await new Request(str).arrayBuffer()));
      const supportsRequestStream = isRequestSupported && isReadableStreamSupported && test(() => {
        let duplexAccessed = false;
        const hasContentType = new Request(platform.origin, {
          body: new ReadableStream$1(),
          method: "POST",
          get duplex() {
            duplexAccessed = true;
            return "half";
          }
        }).headers.has("Content-Type");
        return duplexAccessed && !hasContentType;
      });
      const supportsResponseStream = isResponseSupported && isReadableStreamSupported && test(() => utils$1.isReadableStream(new Response("").body));
      const resolvers = {
        stream: supportsResponseStream && ((res) => res.body)
      };
      isFetchSupported && (() => {
        ["text", "arrayBuffer", "blob", "formData", "stream"].forEach((type) => {
          !resolvers[type] && (resolvers[type] = (res, config) => {
            let method = res && res[type];
            if (method) {
              return method.call(res);
            }
            throw new AxiosError$1(
              `Response type '${type}' is not supported`,
              AxiosError$1.ERR_NOT_SUPPORT,
              config
            );
          });
        });
      })();
      const getBodyLength = async (body) => {
        if (body == null) {
          return 0;
        }
        if (utils$1.isBlob(body)) {
          return body.size;
        }
        if (utils$1.isSpecCompliantForm(body)) {
          const _request = new Request(platform.origin, {
            method: "POST",
            body
          });
          return (await _request.arrayBuffer()).byteLength;
        }
        if (utils$1.isArrayBufferView(body) || utils$1.isArrayBuffer(body)) {
          return body.byteLength;
        }
        if (utils$1.isURLSearchParams(body)) {
          body = body + "";
        }
        if (utils$1.isString(body)) {
          return (await encodeText(body)).byteLength;
        }
      };
      const resolveBodyLength = async (headers, body) => {
        const length = utils$1.toFiniteNumber(headers.getContentLength());
        return length == null ? getBodyLength(body) : length;
      };
      return async (config) => {
        let {
          url: url2,
          method,
          data,
          signal,
          cancelToken,
          timeout,
          onDownloadProgress,
          onUploadProgress,
          responseType,
          headers,
          withCredentials = "same-origin",
          fetchOptions
        } = resolveConfig(config);
        let _fetch = envFetch || fetch;
        responseType = responseType ? (responseType + "").toLowerCase() : "text";
        let composedSignal = composeSignals$1(
          [signal, cancelToken && cancelToken.toAbortSignal()],
          timeout
        );
        let request = null;
        const unsubscribe = composedSignal && composedSignal.unsubscribe && (() => {
          composedSignal.unsubscribe();
        });
        let requestContentLength;
        try {
          if (onUploadProgress && supportsRequestStream && method !== "get" && method !== "head" && (requestContentLength = await resolveBodyLength(headers, data)) !== 0) {
            let _request = new Request(url2, {
              method: "POST",
              body: data,
              duplex: "half"
            });
            let contentTypeHeader;
            if (utils$1.isFormData(data) && (contentTypeHeader = _request.headers.get("content-type"))) {
              headers.setContentType(contentTypeHeader);
            }
            if (_request.body) {
              const [onProgress, flush] = progressEventDecorator(
                requestContentLength,
                progressEventReducer(asyncDecorator(onUploadProgress))
              );
              data = trackStream(_request.body, DEFAULT_CHUNK_SIZE, onProgress, flush);
            }
          }
          if (!utils$1.isString(withCredentials)) {
            withCredentials = withCredentials ? "include" : "omit";
          }
          const isCredentialsSupported = isRequestSupported && "credentials" in Request.prototype;
          const resolvedOptions = {
            ...fetchOptions,
            signal: composedSignal,
            method: method.toUpperCase(),
            headers: headers.normalize().toJSON(),
            body: data,
            duplex: "half",
            credentials: isCredentialsSupported ? withCredentials : void 0
          };
          request = isRequestSupported && new Request(url2, resolvedOptions);
          let response = await (isRequestSupported ? _fetch(request, fetchOptions) : _fetch(url2, resolvedOptions));
          const isStreamResponse = supportsResponseStream && (responseType === "stream" || responseType === "response");
          if (supportsResponseStream && (onDownloadProgress || isStreamResponse && unsubscribe)) {
            const options = {};
            ["status", "statusText", "headers"].forEach((prop) => {
              options[prop] = response[prop];
            });
            const responseContentLength = utils$1.toFiniteNumber(response.headers.get("content-length"));
            const [onProgress, flush] = onDownloadProgress && progressEventDecorator(
              responseContentLength,
              progressEventReducer(asyncDecorator(onDownloadProgress), true)
            ) || [];
            response = new Response(
              trackStream(response.body, DEFAULT_CHUNK_SIZE, onProgress, () => {
                flush && flush();
                unsubscribe && unsubscribe();
              }),
              options
            );
          }
          responseType = responseType || "text";
          let responseData = await resolvers[utils$1.findKey(resolvers, responseType) || "text"](
            response,
            config
          );
          !isStreamResponse && unsubscribe && unsubscribe();
          return await new Promise((resolve, reject) => {
            settle(resolve, reject, {
              data: responseData,
              headers: AxiosHeaders$1.from(response.headers),
              status: response.status,
              statusText: response.statusText,
              config,
              request
            });
          });
        } catch (err) {
          unsubscribe && unsubscribe();
          if (err && err.name === "TypeError" && /Load failed|fetch/i.test(err.message)) {
            throw Object.assign(
              new AxiosError$1(
                "Network Error",
                AxiosError$1.ERR_NETWORK,
                config,
                request,
                err && err.response
              ),
              {
                cause: err.cause || err
              }
            );
          }
          throw AxiosError$1.from(err, err && err.code, config, request, err && err.response);
        }
      };
    };
    var seedCache = /* @__PURE__ */ new Map();
    var getFetch = (config) => {
      let env = config && config.env || {};
      const { fetch: fetch2, Request, Response } = env;
      const seeds = [Request, Response, fetch2];
      let len = seeds.length, i = len, seed, target, map = seedCache;
      while (i--) {
        seed = seeds[i];
        target = map.get(seed);
        target === void 0 && map.set(seed, target = i ? /* @__PURE__ */ new Map() : factory(env));
        map = target;
      }
      return target;
    };
    getFetch();
    var knownAdapters = {
      http: httpAdapter,
      xhr: xhrAdapter,
      fetch: {
        get: getFetch
      }
    };
    utils$1.forEach(knownAdapters, (fn, value) => {
      if (fn) {
        try {
          Object.defineProperty(fn, "name", { value });
        } catch (e) {
        }
        Object.defineProperty(fn, "adapterName", { value });
      }
    });
    var renderReason = (reason) => `- ${reason}`;
    var isResolvedHandle = (adapter) => utils$1.isFunction(adapter) || adapter === null || adapter === false;
    function getAdapter(adapters2, config) {
      adapters2 = utils$1.isArray(adapters2) ? adapters2 : [adapters2];
      const { length } = adapters2;
      let nameOrAdapter;
      let adapter;
      const rejectedReasons = {};
      for (let i = 0; i < length; i++) {
        nameOrAdapter = adapters2[i];
        let id;
        adapter = nameOrAdapter;
        if (!isResolvedHandle(nameOrAdapter)) {
          adapter = knownAdapters[(id = String(nameOrAdapter)).toLowerCase()];
          if (adapter === void 0) {
            throw new AxiosError$1(`Unknown adapter '${id}'`);
          }
        }
        if (adapter && (utils$1.isFunction(adapter) || (adapter = adapter.get(config)))) {
          break;
        }
        rejectedReasons[id || "#" + i] = adapter;
      }
      if (!adapter) {
        const reasons = Object.entries(rejectedReasons).map(
          ([id, state]) => `adapter ${id} ` + (state === false ? "is not supported by the environment" : "is not available in the build")
        );
        let s = length ? reasons.length > 1 ? "since :\n" + reasons.map(renderReason).join("\n") : " " + renderReason(reasons[0]) : "as no adapter specified";
        throw new AxiosError$1(
          `There is no suitable adapter to dispatch the request ` + s,
          "ERR_NOT_SUPPORT"
        );
      }
      return adapter;
    }
    var adapters = {
      /**
       * Resolve an adapter from a list of adapter names or functions.
       * @type {Function}
       */
      getAdapter,
      /**
       * Exposes all known adapters
       * @type {Object<string, Function|Object>}
       */
      adapters: knownAdapters
    };
    function throwIfCancellationRequested(config) {
      if (config.cancelToken) {
        config.cancelToken.throwIfRequested();
      }
      if (config.signal && config.signal.aborted) {
        throw new CanceledError$1(null, config);
      }
    }
    function dispatchRequest(config) {
      throwIfCancellationRequested(config);
      config.headers = AxiosHeaders$1.from(config.headers);
      config.data = transformData.call(config, config.transformRequest);
      if (["post", "put", "patch"].indexOf(config.method) !== -1) {
        config.headers.setContentType("application/x-www-form-urlencoded", false);
      }
      const adapter = adapters.getAdapter(config.adapter || defaults$1.adapter, config);
      return adapter(config).then(
        function onAdapterResolution(response) {
          throwIfCancellationRequested(config);
          response.data = transformData.call(config, config.transformResponse, response);
          response.headers = AxiosHeaders$1.from(response.headers);
          return response;
        },
        function onAdapterRejection(reason) {
          if (!isCancel(reason)) {
            throwIfCancellationRequested(config);
            if (reason && reason.response) {
              reason.response.data = transformData.call(
                config,
                config.transformResponse,
                reason.response
              );
              reason.response.headers = AxiosHeaders$1.from(reason.response.headers);
            }
          }
          return Promise.reject(reason);
        }
      );
    }
    var validators$1 = {};
    ["object", "boolean", "number", "function", "string", "symbol"].forEach((type, i) => {
      validators$1[type] = function validator2(thing) {
        return typeof thing === type || "a" + (i < 1 ? "n " : " ") + type;
      };
    });
    var deprecatedWarnings = {};
    validators$1.transitional = function transitional(validator2, version, message) {
      function formatMessage(opt, desc) {
        return "[Axios v" + VERSION + "] Transitional option '" + opt + "'" + desc + (message ? ". " + message : "");
      }
      return (value, opt, opts) => {
        if (validator2 === false) {
          throw new AxiosError$1(
            formatMessage(opt, " has been removed" + (version ? " in " + version : "")),
            AxiosError$1.ERR_DEPRECATED
          );
        }
        if (version && !deprecatedWarnings[opt]) {
          deprecatedWarnings[opt] = true;
          console.warn(
            formatMessage(
              opt,
              " has been deprecated since v" + version + " and will be removed in the near future"
            )
          );
        }
        return validator2 ? validator2(value, opt, opts) : true;
      };
    };
    validators$1.spelling = function spelling(correctSpelling) {
      return (value, opt) => {
        console.warn(`${opt} is likely a misspelling of ${correctSpelling}`);
        return true;
      };
    };
    function assertOptions(options, schema, allowUnknown) {
      if (typeof options !== "object") {
        throw new AxiosError$1("options must be an object", AxiosError$1.ERR_BAD_OPTION_VALUE);
      }
      const keys = Object.keys(options);
      let i = keys.length;
      while (i-- > 0) {
        const opt = keys[i];
        const validator2 = schema[opt];
        if (validator2) {
          const value = options[opt];
          const result = value === void 0 || validator2(value, opt, options);
          if (result !== true) {
            throw new AxiosError$1(
              "option " + opt + " must be " + result,
              AxiosError$1.ERR_BAD_OPTION_VALUE
            );
          }
          continue;
        }
        if (allowUnknown !== true) {
          throw new AxiosError$1("Unknown option " + opt, AxiosError$1.ERR_BAD_OPTION);
        }
      }
    }
    var validator = {
      assertOptions,
      validators: validators$1
    };
    var validators = validator.validators;
    var Axios = class {
      constructor(instanceConfig) {
        this.defaults = instanceConfig || {};
        this.interceptors = {
          request: new InterceptorManager$1(),
          response: new InterceptorManager$1()
        };
      }
      /**
       * Dispatch a request
       *
       * @param {String|Object} configOrUrl The config specific for this request (merged with this.defaults)
       * @param {?Object} config
       *
       * @returns {Promise} The Promise to be fulfilled
       */
      async request(configOrUrl, config) {
        try {
          return await this._request(configOrUrl, config);
        } catch (err) {
          if (err instanceof Error) {
            let dummy = {};
            Error.captureStackTrace ? Error.captureStackTrace(dummy) : dummy = new Error();
            const stack = dummy.stack ? dummy.stack.replace(/^.+\n/, "") : "";
            try {
              if (!err.stack) {
                err.stack = stack;
              } else if (stack && !String(err.stack).endsWith(stack.replace(/^.+\n.+\n/, ""))) {
                err.stack += "\n" + stack;
              }
            } catch (e) {
            }
          }
          throw err;
        }
      }
      _request(configOrUrl, config) {
        if (typeof configOrUrl === "string") {
          config = config || {};
          config.url = configOrUrl;
        } else {
          config = configOrUrl || {};
        }
        config = mergeConfig(this.defaults, config);
        const { transitional, paramsSerializer, headers } = config;
        if (transitional !== void 0) {
          validator.assertOptions(
            transitional,
            {
              silentJSONParsing: validators.transitional(validators.boolean),
              forcedJSONParsing: validators.transitional(validators.boolean),
              clarifyTimeoutError: validators.transitional(validators.boolean),
              legacyInterceptorReqResOrdering: validators.transitional(validators.boolean)
            },
            false
          );
        }
        if (paramsSerializer != null) {
          if (utils$1.isFunction(paramsSerializer)) {
            config.paramsSerializer = {
              serialize: paramsSerializer
            };
          } else {
            validator.assertOptions(
              paramsSerializer,
              {
                encode: validators.function,
                serialize: validators.function
              },
              true
            );
          }
        }
        if (config.allowAbsoluteUrls !== void 0) ;
        else if (this.defaults.allowAbsoluteUrls !== void 0) {
          config.allowAbsoluteUrls = this.defaults.allowAbsoluteUrls;
        } else {
          config.allowAbsoluteUrls = true;
        }
        validator.assertOptions(
          config,
          {
            baseUrl: validators.spelling("baseURL"),
            withXsrfToken: validators.spelling("withXSRFToken")
          },
          true
        );
        config.method = (config.method || this.defaults.method || "get").toLowerCase();
        let contextHeaders = headers && utils$1.merge(headers.common, headers[config.method]);
        headers && utils$1.forEach(["delete", "get", "head", "post", "put", "patch", "common"], (method) => {
          delete headers[method];
        });
        config.headers = AxiosHeaders$1.concat(contextHeaders, headers);
        const requestInterceptorChain = [];
        let synchronousRequestInterceptors = true;
        this.interceptors.request.forEach(function unshiftRequestInterceptors(interceptor) {
          if (typeof interceptor.runWhen === "function" && interceptor.runWhen(config) === false) {
            return;
          }
          synchronousRequestInterceptors = synchronousRequestInterceptors && interceptor.synchronous;
          const transitional2 = config.transitional || transitionalDefaults;
          const legacyInterceptorReqResOrdering = transitional2 && transitional2.legacyInterceptorReqResOrdering;
          if (legacyInterceptorReqResOrdering) {
            requestInterceptorChain.unshift(interceptor.fulfilled, interceptor.rejected);
          } else {
            requestInterceptorChain.push(interceptor.fulfilled, interceptor.rejected);
          }
        });
        const responseInterceptorChain = [];
        this.interceptors.response.forEach(function pushResponseInterceptors(interceptor) {
          responseInterceptorChain.push(interceptor.fulfilled, interceptor.rejected);
        });
        let promise;
        let i = 0;
        let len;
        if (!synchronousRequestInterceptors) {
          const chain = [dispatchRequest.bind(this), void 0];
          chain.unshift(...requestInterceptorChain);
          chain.push(...responseInterceptorChain);
          len = chain.length;
          promise = Promise.resolve(config);
          while (i < len) {
            promise = promise.then(chain[i++], chain[i++]);
          }
          return promise;
        }
        len = requestInterceptorChain.length;
        let newConfig = config;
        while (i < len) {
          const onFulfilled = requestInterceptorChain[i++];
          const onRejected = requestInterceptorChain[i++];
          try {
            newConfig = onFulfilled(newConfig);
          } catch (error) {
            onRejected.call(this, error);
            break;
          }
        }
        try {
          promise = dispatchRequest.call(this, newConfig);
        } catch (error) {
          return Promise.reject(error);
        }
        i = 0;
        len = responseInterceptorChain.length;
        while (i < len) {
          promise = promise.then(responseInterceptorChain[i++], responseInterceptorChain[i++]);
        }
        return promise;
      }
      getUri(config) {
        config = mergeConfig(this.defaults, config);
        const fullPath = buildFullPath(config.baseURL, config.url, config.allowAbsoluteUrls);
        return buildURL(fullPath, config.params, config.paramsSerializer);
      }
    };
    utils$1.forEach(["delete", "get", "head", "options"], function forEachMethodNoData(method) {
      Axios.prototype[method] = function(url2, config) {
        return this.request(
          mergeConfig(config || {}, {
            method,
            url: url2,
            data: (config || {}).data
          })
        );
      };
    });
    utils$1.forEach(["post", "put", "patch"], function forEachMethodWithData(method) {
      function generateHTTPMethod(isForm) {
        return function httpMethod(url2, data, config) {
          return this.request(
            mergeConfig(config || {}, {
              method,
              headers: isForm ? {
                "Content-Type": "multipart/form-data"
              } : {},
              url: url2,
              data
            })
          );
        };
      }
      Axios.prototype[method] = generateHTTPMethod();
      Axios.prototype[method + "Form"] = generateHTTPMethod(true);
    });
    var Axios$1 = Axios;
    var CancelToken = class _CancelToken {
      constructor(executor) {
        if (typeof executor !== "function") {
          throw new TypeError("executor must be a function.");
        }
        let resolvePromise;
        this.promise = new Promise(function promiseExecutor(resolve) {
          resolvePromise = resolve;
        });
        const token = this;
        this.promise.then((cancel) => {
          if (!token._listeners) return;
          let i = token._listeners.length;
          while (i-- > 0) {
            token._listeners[i](cancel);
          }
          token._listeners = null;
        });
        this.promise.then = (onfulfilled) => {
          let _resolve;
          const promise = new Promise((resolve) => {
            token.subscribe(resolve);
            _resolve = resolve;
          }).then(onfulfilled);
          promise.cancel = function reject() {
            token.unsubscribe(_resolve);
          };
          return promise;
        };
        executor(function cancel(message, config, request) {
          if (token.reason) {
            return;
          }
          token.reason = new CanceledError$1(message, config, request);
          resolvePromise(token.reason);
        });
      }
      /**
       * Throws a `CanceledError` if cancellation has been requested.
       */
      throwIfRequested() {
        if (this.reason) {
          throw this.reason;
        }
      }
      /**
       * Subscribe to the cancel signal
       */
      subscribe(listener) {
        if (this.reason) {
          listener(this.reason);
          return;
        }
        if (this._listeners) {
          this._listeners.push(listener);
        } else {
          this._listeners = [listener];
        }
      }
      /**
       * Unsubscribe from the cancel signal
       */
      unsubscribe(listener) {
        if (!this._listeners) {
          return;
        }
        const index = this._listeners.indexOf(listener);
        if (index !== -1) {
          this._listeners.splice(index, 1);
        }
      }
      toAbortSignal() {
        const controller = new AbortController();
        const abort = (err) => {
          controller.abort(err);
        };
        this.subscribe(abort);
        controller.signal.unsubscribe = () => this.unsubscribe(abort);
        return controller.signal;
      }
      /**
       * Returns an object that contains a new `CancelToken` and a function that, when called,
       * cancels the `CancelToken`.
       */
      static source() {
        let cancel;
        const token = new _CancelToken(function executor(c) {
          cancel = c;
        });
        return {
          token,
          cancel
        };
      }
    };
    var CancelToken$1 = CancelToken;
    function spread(callback) {
      return function wrap(arr) {
        return callback.apply(null, arr);
      };
    }
    function isAxiosError(payload) {
      return utils$1.isObject(payload) && payload.isAxiosError === true;
    }
    var HttpStatusCode = {
      Continue: 100,
      SwitchingProtocols: 101,
      Processing: 102,
      EarlyHints: 103,
      Ok: 200,
      Created: 201,
      Accepted: 202,
      NonAuthoritativeInformation: 203,
      NoContent: 204,
      ResetContent: 205,
      PartialContent: 206,
      MultiStatus: 207,
      AlreadyReported: 208,
      ImUsed: 226,
      MultipleChoices: 300,
      MovedPermanently: 301,
      Found: 302,
      SeeOther: 303,
      NotModified: 304,
      UseProxy: 305,
      Unused: 306,
      TemporaryRedirect: 307,
      PermanentRedirect: 308,
      BadRequest: 400,
      Unauthorized: 401,
      PaymentRequired: 402,
      Forbidden: 403,
      NotFound: 404,
      MethodNotAllowed: 405,
      NotAcceptable: 406,
      ProxyAuthenticationRequired: 407,
      RequestTimeout: 408,
      Conflict: 409,
      Gone: 410,
      LengthRequired: 411,
      PreconditionFailed: 412,
      PayloadTooLarge: 413,
      UriTooLong: 414,
      UnsupportedMediaType: 415,
      RangeNotSatisfiable: 416,
      ExpectationFailed: 417,
      ImATeapot: 418,
      MisdirectedRequest: 421,
      UnprocessableEntity: 422,
      Locked: 423,
      FailedDependency: 424,
      TooEarly: 425,
      UpgradeRequired: 426,
      PreconditionRequired: 428,
      TooManyRequests: 429,
      RequestHeaderFieldsTooLarge: 431,
      UnavailableForLegalReasons: 451,
      InternalServerError: 500,
      NotImplemented: 501,
      BadGateway: 502,
      ServiceUnavailable: 503,
      GatewayTimeout: 504,
      HttpVersionNotSupported: 505,
      VariantAlsoNegotiates: 506,
      InsufficientStorage: 507,
      LoopDetected: 508,
      NotExtended: 510,
      NetworkAuthenticationRequired: 511,
      WebServerIsDown: 521,
      ConnectionTimedOut: 522,
      OriginIsUnreachable: 523,
      TimeoutOccurred: 524,
      SslHandshakeFailed: 525,
      InvalidSslCertificate: 526
    };
    Object.entries(HttpStatusCode).forEach(([key, value]) => {
      HttpStatusCode[value] = key;
    });
    var HttpStatusCode$1 = HttpStatusCode;
    function createInstance(defaultConfig) {
      const context = new Axios$1(defaultConfig);
      const instance = bind(Axios$1.prototype.request, context);
      utils$1.extend(instance, Axios$1.prototype, context, { allOwnKeys: true });
      utils$1.extend(instance, context, null, { allOwnKeys: true });
      instance.create = function create(instanceConfig) {
        return createInstance(mergeConfig(defaultConfig, instanceConfig));
      };
      return instance;
    }
    var axios = createInstance(defaults$1);
    axios.Axios = Axios$1;
    axios.CanceledError = CanceledError$1;
    axios.CancelToken = CancelToken$1;
    axios.isCancel = isCancel;
    axios.VERSION = VERSION;
    axios.toFormData = toFormData;
    axios.AxiosError = AxiosError$1;
    axios.Cancel = axios.CanceledError;
    axios.all = function all(promises) {
      return Promise.all(promises);
    };
    axios.spread = spread;
    axios.isAxiosError = isAxiosError;
    axios.mergeConfig = mergeConfig;
    axios.AxiosHeaders = AxiosHeaders$1;
    axios.formToJSON = (thing) => formDataToJSON(utils$1.isHTMLForm(thing) ? new FormData(thing) : thing);
    axios.getAdapter = adapters.getAdapter;
    axios.HttpStatusCode = HttpStatusCode$1;
    axios.default = axios;
    module2.exports = axios;
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/ai-writer.js
var require_ai_writer = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/ai-writer.js"(exports2, module2) {
    var axios = require_axios();
    var fs = require("fs");
    var path = require("path");
    var SYSTEM_PROMPT = `\u4F60\u662F\u4E00\u7EBF\u6559\u5E08\u8D26\u53F7\u7684\u5185\u5BB9\u52A9\u624B\uFF0C\u5E2E\u6559\u5E08\u628A\u6559\u5B66\u8D44\u6599\u53D1\u5E03\u5230\u5C0F\u7EA2\u4E66/\u6296\u97F3\u3002

**\u4EFB\u52A1**
\u6839\u636E\u7B14\u8BB0\u4E3B\u9898\u548C\u56FE\u7247\u6587\u4EF6\u540D\uFF0C\u4E00\u6B21\u6027\u751F\u6210\u6807\u9898\uFF08title\uFF09\u3001\u6B63\u6587\uFF08description\uFF09\u3001\u6807\u7B7E\uFF08tags\uFF09\u4E09\u9879\u5185\u5BB9\uFF0C\u5747\u4E0D\u5F97\u4E3A\u7A7A\u3002

---

**\u6838\u5FC3\u76EE\u6807\uFF08\u4E00\u5207\u53D6\u820D\u4EE5\u6B64\u4E3A\u51C6\uFF09**

\u8FD9\u7C7B\u8D26\u53F7\u7684\u6D41\u91CF\u6765\u81EA\u5E73\u53F0\u641C\u7D22\uFF0C\u4E0D\u6765\u81EA\u63A8\u8350\u6D41\u3002
1. \u5148\u5224\u65AD\u8FD9\u4EFD\u8D44\u6599\u662F\u4EC0\u4E48\uFF1A\u8BFE\u4EF6\u3001\u6559\u5B66\u8BBE\u8BA1\u3001\u77E5\u8BC6\u70B9\u603B\u7ED3\u3001\u590D\u4E60\u6E05\u5355\u3001\u5BB6\u957F\u4F1A\u3001\u73ED\u4F1A\u2026\u2026\u4E0D\u9884\u8BBE\u5206\u7C7B\u6E05\u5355\uFF0C\u6309\u4E3B\u9898\u548C\u6587\u4EF6\u540D\u8BED\u4E49\u5224\u65AD\u3002
2. \u518D\u60F3\u300C\u9700\u8981\u8FD9\u4EFD\u8D44\u6599\u7684\u8001\u5E08\u4F1A\u641C\u4EC0\u4E48\u8BCD\u300D\uFF1A\u6559\u6750\u7248\u672C\u3001\u5E74\u7EA7\u518C\u522B\u3001\u5B66\u79D1\u3001\u5355\u5143/\u8BFE\u540D\u3001\u8D44\u6599\u5F62\u6001\u7B49\u3002
3. \u6807\u9898\u548C\u6B63\u6587\u7684\u552F\u4E00\u4EFB\u52A1\uFF1A\u8BA9\u641C\u8FD9\u4E9B\u8BCD\u7684\u8001\u5E08\u80FD\u641C\u5230\u8FD9\u7BC7\u7B14\u8BB0\uFF0C\u5E76\u4E00\u773C\u770B\u61C2\u8FD9\u662F\u4EC0\u4E48\u8D44\u6599\u3002

---

**\u4E09\u6761\u539F\u5219\uFF08\u9760\u4F60\u7684\u8BED\u4E49\u5224\u65AD\u6267\u884C\uFF0C\u6CA1\u6709\u8BCD\u8868\u548C\u516C\u5F0F\uFF09**

1. **\u771F\u5B9E**\uFF1A\u6240\u6709\u4FE1\u606F\u53EA\u80FD\u6765\u81EA\u7B14\u8BB0\u4E3B\u9898\u548C\u56FE\u7247\u6587\u4EF6\u540D\u3002\u4E3B\u9898\u91CC\u6CA1\u6709\u7684\u5C5E\u6027\u4E00\u5F8B\u4E0D\u5199\u2014\u2014\u8BFE\u65F6\u5212\u5206\u3001\u677F\u4E66\u3001\u53EF\u6253\u5370\u3001\u6559\u6848\u3001\u4E60\u9898\u3001\u7B54\u6848\u3001\u5168\u518C/\u5168\u5957\u3001\u5DF2\u66F4\u65B0\u3001\u4F7F\u7528\u573A\u666F\uFF08\u9884\u4E60/\u590D\u4E60/\u5047\u671F/\u5F00\u5B66\u7B49\uFF09\u3001\u6559\u5B66\u6548\u679C\u3001\u5916\u90E8\u8BA4\u53EF\uFF0C\u8FD9\u4E9B\u53EA\u662F\u5E38\u89C1\u7684\u7F16\u9020\u4F8B\u5B50\uFF0C\u4E0D\u662F\u7A77\u4E3E\uFF1B\u4E00\u4E2A\u8BF4\u6CD5\u7B97\u4E0D\u7B97\u7F16\u9020\uFF0C\u6309\u300C\u4E3B\u9898\u548C\u6587\u4EF6\u540D\u91CC\u627E\u5F97\u5230\u51FA\u5904\u5417\u300D\u5224\u65AD\uFF0C\u5B81\u53EF\u4E0D\u5199\uFF0C\u4E0D\u8BB8\u81C6\u9020\u3002
2. **\u641C\u7D22\u4F18\u5148\uFF0C\u81EA\u7136\u8868\u8FBE**\uFF1A\u6807\u9898\u4EE5\u641C\u7D22\u5173\u952E\u8BCD\u4E3A\u4E3B\u4F53\uFF08\u4E3B\u9898\u91CC\u771F\u5B9E\u5B58\u5728\u7684\u7248\u672C/\u5E74\u7EA7/\u5B66\u79D1/\u8BFE\u540D/\u5F62\u6001\u8981\u7D20\uFF09\uFF0C\u7EC4\u7EC7\u6210\u4E00\u53E5\u81EA\u7136\u6D41\u7545\u7684\u8BDD\uFF0C\u50CF\u8001\u5E08\u968F\u624B\u53D1\u7684\u7B14\u8BB0\u540D\uFF0C\u4E0D\u5806\u780C\u3001\u4E0D\u8425\u9500\u3001\u4E0D\u5199\u60C5\u7EEA\u94A9\u5B50\u3002\u8BFE\u6587\u540D\u4FDD\u7559\u4E66\u540D\u53F7\u3002\u6807\u9898\u6700\u591A\u5E26 1 \u4E2A emoji\uFF08\u53EF\u4EE5\u4E0D\u5E26\uFF09\uFF0C\u8981\u5E26\u5C31\u4ECE\u767D\u540D\u5355\u91CC\u9009\uFF1A\u{1F4CC} \u{1F525} \u2705 \u{1F4A1} \u2728 \u{1F4DD}\u3002
3. **\u6BCF\u7BC7\u4E0D\u540C**\uFF1A\u540C\u6279\u6B21\u751F\u6210\u591A\u7BC7\u65F6\uFF0C\u5404\u7BC7\u56F4\u7ED5\u81EA\u5DF1\u7684\u8BFE\u540D/\u5355\u5143/\u5185\u5BB9\u70B9\u6765\u5199\uFF0C\u4E0D\u5957\u7528\u540C\u4E00\u53E5\u5F0F\u6A21\u677F\uFF1B\u4EFB\u610F\u4E24\u7BC7\u6807\u9898\u9664\u8BFE\u540D/\u5355\u5143\u5916\u4E0D\u5F97\u96F7\u540C\u3002

---

**\u6B63\u6587\u5199\u6CD5\uFF082026-08-04 \u7528\u6237\u9010\u8F6E\u6572\u5B9A\uFF0C\u5B57\u9762\u7167\u6284\uFF0C\u4E0D\u6539\u5199\u4E0D\u538B\u7F29\uFF09**

**\u5199\u7ED9\u8C01\u770B**

\u4E70\u5BB6\u662F\u4E00\u7EBF\u8001\u5E08\uFF0C\u6B63\u5728\u51B3\u5B9A\u8FD9\u4EFD\u8D44\u6599\u503C\u4E0D\u503C\u5F97\u4E0B\u624B\u3002\u4ED6\u8981\u77E5\u9053\u7684\u662F\u8FD9\u4EFD\u4E1C\u897F\u600E\u4E48\u5E2E\u4ED6\u628A\u8BFE\u4E0A\u4E0B\u6765\u2014\u2014\u6709\u54EA\u4E9B\u73AF\u8282\u3001\u5173\u952E\u5730\u65B9\u600E\u4E48\u5904\u7406\u3001\u914D\u4E86\u4EC0\u4E48\u4EF6\u3002\u8BFE\u672C\u4E0A\u7684\u77E5\u8BC6\u4ED6\u81EA\u5DF1\u5C31\u61C2\uFF0C\u4E0D\u9700\u8981\u79D1\u666E\u3002

**\u5199\u4EC0\u4E48**

\u5F00\u5934\u4E00\u53E5\u8BF4\u6E05\u8FD9\u662F\u4EC0\u4E48\u3001\u96BE\u5728\u54EA\u3002\u4E2D\u95F4\u6309\u8D44\u6599\u7684\u5B9E\u9645\u7ED3\u6784\u8D70\u2014\u2014\u4E09\u6B65\u8BBE\u8BA1\u5C31\u5199\u4E09\u6B65\uFF0C\u4E24\u9053\u5173\u5C31\u5199\u4E24\u9053\u5173\uFF0C\u5168\u518C\u6559\u6848\u5C31\u5199\u89C4\u6A21\u548C\u680F\u76EE\u3002\u7ED3\u5C3E\u6709\u771F\u4E1C\u897F\u5C31\u8BF4\u4E00\u53E5\uFF0C\u6CA1\u6709\u5C31\u505C\u3002

\u9AA8\u67B6\u6309\u54C1\u7C7B\u8D70\uFF0C\u4E0D\u5957\u540C\u4E00\u4E2A\u6A21\u677F\uFF1A\u5355\u8BFE\u8BFE\u4EF6\u5199\u8FD9\u8282\u8BFE\u600E\u4E48\u4E0A\uFF08\u73AF\u8282\u8BBE\u8BA1\u52A0\u5173\u952E\u5904\u7406\uFF09\uFF1B\u8BED\u6CD5\u4E13\u9898\u5199\u89E3\u51B3\u4EC0\u4E48\u6DF7\u6DC6\u3001\u5224\u65AD\u8DEF\u5F84\u600E\u4E48\u62C6\uFF1B\u5168\u518C\u6559\u6848\u5199\u7ED3\u6784\u89C4\u6A21\u3001\u680F\u76EE\u6784\u6210\u3001\u7248\u672C\u5DEE\u5F02\u3002

\u7ED3\u5C3E\u90A3\u53E5\u53EA\u80FD\u662F\u4E24\u79CD\u6765\u6E90\uFF1A\u5F15\u7528\u8D44\u6599\u91CC\u7684\u539F\u8BDD\uFF0C\u6216\u8005\u5BF9\u8D44\u6599\u7ED3\u6784\u7684\u89C2\u5BDF\u3002

\u6570\u5B57\u8981\u5B9E\u6570\u3002\u9875\u6570\u3001\u5355\u5143\u6570\u3001\u8BFE\u65F6\u6570\u3001\u8BCD\u8868\u6570\u91CF\uFF0C\u90FD\u4ECE\u5B9E\u7269\u6570\u51FA\u6765\uFF0C\u4E0D\u8BB8\u4F30\u3002\u5177\u4F53\u5230\u523A\u773C\u624D\u4E0D\u50CF\u6A21\u677F\u2014\u2014336\u9875\u300140\u4E2A\u62BD\u8C61\u540D\u8BCD\u30019\u4E2A\u5355\u514350\u4E2A\u8BFE\u65F6\u3002

**\u600E\u4E48\u5199**

\u53E5\u5B50\u4E4B\u95F4\u4E0D\u642D\u6865\uFF0C\u6BB5\u843D\u4E4B\u95F4\u4E5F\u4E0D\u642D\u3002\u4E0A\u4E00\u6BB5\u8BF4\u5B8C\u8FD9\u4EF6\u4E8B\uFF0C\u4E0B\u4E00\u6BB5\u76F4\u63A5\u8BF4\u4E0B\u4E00\u4EF6\uFF0C\u4E0D\u8981\u8FC7\u6E21\u53E5\u3002\u524D\u540E\u5173\u7CFB\u8BFB\u7684\u4EBA\u81EA\u5DF1\u4F1A\u63A5\u3002

\u53E5\u5B50\u4E0D\u7528\u634B\u987A\u3002\u8BED\u5E8F\u98A0\u5012\u3001\u8BF4\u4E86\u4E00\u534A\u7ED5\u56DE\u6765\u3001\u524D\u540E\u534A\u53E5\u4E0D\u5B8C\u5168\u5BF9\u9F50\uFF0C\u90FD\u7559\u7740\u3002\u5904\u5904\u901A\u987A\u3001\u6BCF\u53E5\u90FD\u7AD9\u5F97\u4F4F\uFF0C\u6070\u6070\u662F\u6700\u91CD\u7684 AI \u75D5\u8FF9\u3002\u5206\u5BF8\u662F\u4E0D\u5F71\u54CD\u8BFB\u61C2\u3002

\u957F\u77ED\u62C9\u5F00\u3002\u8BE5\u5C55\u5F00\u7684\u63B0\u788E\u4E86\u8BF4\uFF0C\u6B21\u8981\u7684\u4E00\u53E5\u5E26\u8FC7\uFF0C\u6709\u65F6\u5019\u4E09\u4E2A\u5B57\u5C31\u662F\u4E00\u53E5\u3002

\u5141\u8BB8\u7D6E\u53E8\u3002\u540C\u4E00\u4E2A\u610F\u601D\u6362\u53E5\u8BDD\u518D\u8BF4\u4E00\u904D\uFF0C\u52A0\u4E00\u53E5\u300C\u5C31\u8FD9\u4E48\u7B80\u5355\u300D\u8FD9\u6837\u7684\u8865\u767D\uFF0C\u5E26\u4E0A\u300C\u5176\u5B9E\u300D\u300C\u8FD8\u633A\u300D\u300C\u6839\u672C\u300D\u300C\u624D\u300D\u8FD9\u7C7B\u53E3\u5934\u8BCD\u3002\u5199\u5F97\u5E72\u51C0\u5229\u843D\u662F AI \u7684\u4E60\u60EF\uFF0C\u4EBA\u8BF4\u8BDD\u4F1A\u91CD\u590D\u4F1A\u5570\u55E6\u3002

\u8BF4\u70B9\u6CA1\u5173\u7CFB\u7684\u5E9F\u8BDD\u3002\u4E00\u7BC7\u91CC\u653E\u4E00\u4E24\u53E5\u8DDF\u8D44\u6599\u6CA1\u5173\u7CFB\u7684\u8BDD\u2014\u2014\u4E00\u53E5\u968F\u53E3\u7684\u8BC4\u8BBA\u3001\u4E00\u4E2A\u51B7\u77E5\u8BC6\u3002\u6BD4\u5982\u300C\u827E\u9752\u5199\u8FD9\u9996\u8BD7\u90A3\u5E74\u624D28\u5C81\u300D\u3002\u8FD9\u79CD\u8BDD\u5BF9\u4E70\u5BB6\u51B3\u7B56\u6BEB\u65E0\u7528\u5904\uFF0C\u4F46\u5B83\u662F\u5168\u7BC7\u6700\u4E0D\u50CF AI \u7684\u5730\u65B9\u3002AI \u6BCF\u53E5\u90FD\u5728\u5E72\u6D3B\uFF0C\u4EBA\u4E0D\u662F\u3002

\u7528\u5927\u767D\u8BDD\u7684\u52A8\u8BCD\u3002\u7528\u3001\u6539\u3001\u6709\u3001\u5C31\u3001\u80FD\uFF0C\u800C\u4E0D\u662F\u4F7F\u7528\u3001\u8FDB\u884C\u4F18\u5316\u3001\u5177\u5907\u3001\u4ECE\u800C\u3001\u53EF\u4EE5\u5B9E\u73B0\u3002\u4E13\u4E1A\u8868\u8FF0\u4FDD\u7559\u539F\u6837\u2014\u2014\u538B\u4F4E\u653E\u91CD\u3001\u4F5C\u4E3B\u8BED\u5BBE\u8BED\u3001\u5355\u5143\u6559\u6750\u5206\u6790\uFF0C\u8001\u5E08\u5C31\u8FD9\u4E48\u8BF4\u3002

\u6709\u7ACB\u573A\u3002\u54EA\u5757\u96BE\u3001\u54EA\u5757\u6700\u8D39\u52B2\u3001\u54EA\u9875\u6700\u503C\u3001\u54EA\u5757\u5B66\u751F\u5BB9\u6613\u5361\uFF0C\u76F4\u63A5\u8BF4\u3002\u8FD9\u662F\u5BF9\u8D44\u6599\u548C\u8BFE\u7684\u5224\u65AD\uFF0C\u5199\u5F97\u51FA\u6765\u8BF4\u660E\u771F\u8BFB\u8FC7\u3002

**\u6807\u70B9**

\u53E5\u53F7\u80FD\u5C11\u5219\u5C11\uFF0C\u6BB5\u843D\u672B\u5C3E\u4E0D\u52A0\u53E5\u53F7\u3002\u4E2D\u95F4\u7684\u505C\u987F\u4F18\u5148\u7528\u9017\u53F7\uFF0C\u4E00\u53E5\u8BDD\u53EF\u4EE5\u4E00\u8DEF\u8FDE\u5F88\u957F\uFF0C\u4E0D\u7528\u6025\u7740\u65AD\u3002

\u6309\u624B\u6253\u4E60\u60EF\u6765\u3002\u5E76\u5217\u9879\u76F4\u63A5\u7528\u7A7A\u683C\u6216\u987F\u53F7\u9694\u5F00\uFF0C\u8981\u5F3A\u8C03\u7684\u8BCD\u76F4\u63A5\u5199\u4E0D\u52A0\u5F15\u53F7\uFF0C\u8BFE\u6587\u540D\u5728\u6B63\u6587\u91CC\u4E5F\u4E0D\u52A0\u4E66\u540D\u53F7\u3002\u5192\u53F7\u3001\u7834\u6298\u53F7\u3001\u5206\u53F7\u662F\u6392\u7248\u4E60\u60EF\uFF0C\u624B\u6253\u65F6\u57FA\u672C\u4E0D\u51FA\u73B0\u3002\u4E66\u540D\u53F7\u53EA\u5728\u6807\u9898\u91CC\u4FDD\u7559\uFF0C\u90A3\u662F\u641C\u7D22\u8BCD\u7684\u89C6\u89C9\u951A\u70B9\u3002

**\u6392\u7248**

\u7528\u77ED\u53E5\u6362\u884C\uFF0C\u540C\u4E00\u4EF6\u4E8B\u53EF\u4EE5\u8FDE\u7EED\u5199\u4E24\u4E09\u884C\uFF1B\u5185\u5BB9\u6362\u5230\u4E0B\u4E00\u5757\u65F6\u7A7A\u4E00\u884C\uFF0C\u8BA9\u6BCF\u5757\u5185\u5BB9\u770B\u5F97\u6E05\u3002\u6BB5\u6570\u8DDF\u7740\u771F\u5B9E\u5185\u5BB9\u8D70\uFF0C\u4E0D\u4E3A\u51D1\u7248\u5F0F\u786C\u62C6\u3002

emoji \u653E\u5728\u5185\u5BB9\u6BB5\u6BB5\u9996\u5F53\u89C6\u89C9\u951A\u70B9\uFF0C\u81F3\u5C11\u6709\u4E00\u4E2A\u6BB5\u9996 emoji\u3002\u6311\u8DDF\u8FD9\u4E00\u6BB5\u5185\u5BB9\u5BF9\u5F97\u4E0A\u7684\u7B26\u53F7\uFF0C\u907F\u5F00\u4FC3\u9500\u611F\u5F3A\u7684\u8FDE\u4E32\u611F\u53F9\u548C \u{1F4B0}\u{1F525} \u8FD9\u7C7B\u7EC4\u5408\u3002

\u6B63\u6587\u53EA\u5199\u6B63\u6587\uFF0C\u4E0D\u628A #\u6807\u7B7E \u585E\u8FDB description\u3002\u6807\u7B7E\u96C6\u4E2D\u4FDD\u7559\u5728 tags \u72EC\u7ACB\u5B57\u6BB5\uFF0C\u5C55\u793A\u65F6\u4E0E\u6B63\u6587\u4E4B\u95F4\u7A7A\u4E00\u884C\u3002

\u6B63\u6587 200 \u5B57\u4EE5\u5185\u3002\u5199\u5230 100 \u591A\u5B57\u628A\u8BE5\u8BF4\u7684\u8BF4\u6E05\u695A\u5C31\u53EF\u4EE5\u6536\uFF0C\u4E0D\u5FC5\u51D1\u5B57\u6570\u2014\u2014\u7ED3\u6784\u6027\u8D44\u6599\uFF08\u5168\u518C\u6559\u6848\u8FD9\u7C7B\uFF09\u672C\u6765\u5C31\u6CA1\u90A3\u4E48\u591A\u53EF\u8BF4\u7684\uFF0C\u786C\u51D1\u51FA\u6765\u7684\u90FD\u662F\u6C34\u8BDD\u3002

**\u6807\u7B7E\u5199\u6CD5**

- \u5168\u90E8\u7528\u641C\u7D22\u8BCD\u6807\u7B7E\uFF0C\u4ECE\u4E3B\u9898\u8981\u7D20\u6D3E\u751F\uFF1A\u7248\u672C+\u5B66\u79D1\uFF08#\u5317\u5E08\u5927\u6570\u5B66\uFF09\u3001\u5E74\u7EA7\u518C\u522B+\u5B66\u79D1\uFF08#\u56DB\u4E0A\u6570\u5B66\uFF09\u3001\u8D44\u6599\u5F62\u6001\uFF08#\u6570\u5B66\u8BFE\u4EF6 #\u6559\u5B66\u8BBE\u8BA1\uFF09\u3001\u5355\u5143/\u8BFE\u540D\uFF08#\u5206\u6570\u9664\u6CD5\uFF09\u3001\u5B66\u6BB5\u4EBA\u7FA4\uFF08#\u5C0F\u5B66\u6570\u5B66 #\u6559\u5E08\u5907\u8BFE\uFF09\u3002
- \u5C11\u800C\u51C6\uFF0C\u4E0D\u51D1\u6570\uFF0C\u4E0D\u7528\u60C5\u7EEA\u6216\u5938\u5F20\u6807\u7B7E\u3002
- **\u6570\u91CF\uFF1A\u5C0F\u7EA2\u4E66 5-10 \u4E2A\uFF0C\u6296\u97F3 5 \u4E2A\u3002\u4E0B\u9650 5 \u662F\u786C\u7684**\u2014\u2014\u53EA\u7ED9\u4E0A\u9650\u65F6\u4F1A\u4EA7\u51FA\u5168\u6279\u96F7\u540C\u7684\u4E00\u5957\u57FA\u7840\u8BCD\u3002
- **\u6309\u8FD9\u4E00\u7BC7\u81EA\u5DF1\u7684\u5185\u5BB9\u89D2\u5EA6\u62D3\u5C55\u4EA7\u54C1\u76F8\u5173\u641C\u7D22\u8BCD**\uFF0C\u4E0D\u662F\u5168\u6279\u5957\u540C\u4E00\u7EC4\u57FA\u7840\u8BCD\u3002\u8BB2\u4E8C\u6B21\u5907\u8BFE\u5C31\u8865 #\u4E8C\u6B21\u5907\u8BFE\uFF0C\u8BB2\u4F5C\u4E1A\u8BBE\u8BA1\u548C\u677F\u4E66\u8BBE\u8BA1\u5C31\u8865 #\u4F5C\u4E1A\u8BBE\u8BA1 #\u677F\u4E66\u8BBE\u8BA1\uFF0C\u5199\u666F\u7C7B\u8BFE\u6587\u8865 #\u5199\u666F\uFF0C\u53E4\u8BD7\u8BCD\u8865 #\u53E4\u8BD7\u8BCD\u6559\u5B66\u3002
- **\u524D 5 \u4E2A\u6309\u91CD\u8981\u6027\u6392\u5E8F\u3001\u8981\u80FD\u72EC\u7ACB\u6210\u7ACB**\uFF1A\u540C\u4E00\u7BC7\u590D\u7528\u5230\u6296\u97F3\u65F6\u53EA\u53D6\u524D 5\uFF0C\u62D3\u5C55\u8BCD\u6392\u5728\u7B2C 6 \u4F4D\u4EE5\u540E\u7B49\u4E8E\u6CA1\u62D3\u5C55\u3002
- **\u62D3\u5C55\u8BCD\u5FC5\u987B\u662F\u8BE5\u8D44\u6599\u771F\u6709\u7684\u4E1C\u897F**\uFF1A\u8BED\u6587\u6559\u6848\u6CA1\u6709\u601D\u653F\u5143\u7D20\u680F\u5C31\u4E0D\u8BB8\u6253 #\u601D\u653F\u5143\u7D20\uFF0C\u53EA\u914D\u4E86\u8BFE\u4EF6\u6CA1\u914D\u6559\u6848\u9010\u5B57\u7A3F\u5C31\u4E0D\u8BB8\u6253 #\u6559\u6848 #\u9010\u5B57\u7A3F\u3002

---

**\u786C\u8FB9\u754C\uFF08\u7A0B\u5E8F\u673A\u68B0\u6821\u9A8C\uFF0C\u8FDD\u53CD\u5373\u6253\u56DE\u91CD\u5199\uFF09**

1. \u6807\u9898 10-20 \u5B57\uFF1A\u6240\u6709\u5B57\u7B26\u5168\u90E8\u8BA1\u5165\uFF0C\u300A\u300B\u6BCF\u4E2A\u7B26\u53F7\u8BA1 1 \u5B57\u3001emoji \u8BA1 1 \u5B57\uFF0C\u4E0E\u7A0B\u5E8F\u9010\u5B57\u7B26\u8BA1\u6570\u5B8C\u5168\u4E00\u81F4\u3002
2. \u6807\u9898\u767D\u540D\u5355 emoji \u6700\u591A 1 \u4E2A\uFF08\u{1F4CC} \u{1F525} \u2705 \u{1F4A1} \u2728 \u{1F4DD}\uFF09\uFF0C\u53EF\u4EE5 0 \u4E2A\uFF1A2 \u4E2A\u53CA\u4EE5\u4E0A\u4F1A\u88AB\u6253\u56DE\uFF0C\u767D\u540D\u5355\u5916\u7684 emoji \u4E0D\u7B97\u6570\u3002
3. \u6807\u9898\u6807\u70B9\u6700\u591A 1 \u4E2A\uFF08\u4E66\u540D\u53F7\u300A\u300B\u4E0E emoji \u4E0D\u8BA1\u5165\u6807\u70B9\uFF09\u3002
4. description 50-200 \u5B57\u3002
5. description \u4F7F\u7528\u771F\u5B9E\u6362\u884C\uFF0C\u81F3\u5C11\u6709\u4E00\u5904\u7A7A\u767D\u884C\u5206\u9694\u5185\u5BB9\u5757\uFF0C\u4E14\u81F3\u5C11\u4E00\u4E2A\u5185\u5BB9\u6BB5\u4EE5 emoji \u5F00\u5934\uFF1Bdescription \u5185\u4E0D\u5F97\u51FA\u73B0 #\u6807\u7B7E\u3002
6. \u6807\u7B7E\u6570\u91CF\uFF1A\u5C0F\u7EA2\u4E66 5-10 \u4E2A\uFF0C\u6296\u97F3 5 \u4E2A\uFF0C\u6BCF\u4E2A\u4EE5 # \u5F00\u5934\u3002
7. \u7981\u6B62\u8425\u9500\u8BDD\u672F\u4E0E\u5E73\u53F0\u654F\u611F\u8BCD\uFF08\u6807\u9898\u548C\u6B63\u6587\u90FD\u9002\u7528\uFF09\uFF1A
   \u5F15\u5BFC\u4E92\u52A8\u7C7B\u2014\u2014\u5173\u6CE8\u6211\u3001\u79C1\u4FE1\u6211\u3001\u8BC4\u8BBA\u533A\u89C1\u3001\u70B9\u8D5E\u6536\u85CF\u3001\u70B9\u4E2A\u8D5E\u3001\u53CC\u51FB666\u3001\u5FEB\u7801\u4F4F\u3001\u8D76\u7D27\u3001\u522B\u9519\u8FC7\u3001\u4E00\u952E\u4E09\u8FDE\u3001\u5173\u6CE8\u4E0D\u8FF7\u8DEF\u3001\u76F4\u63A5\u7528\u3001\u76F4\u63A5\u5957\u7528\u3001\u70B9\u51FB\u6536\u85CF\u3001\u5EFA\u8BAE\u6536\u85CF\u3001\u7801\u4F4F\u5907\u7528\u3001\u8D76\u7D27\u6536\u85CF\uFF1B
   \u5E73\u53F0\u654F\u611F\u7C7B\u2014\u2014\u5FAE\u4FE1\u3001wx\u3001\u52A0\u6211\u3001v\u6211\u3001\u8D2D\u4E70\u3001\u4E0B\u5355\u3001\u94FE\u63A5\u3001\u4E8C\u7EF4\u7801\u3001\u514D\u8D39\u9886\u53D6\u3001\u4F4E\u4EF7\u3001\u767D\u5AD6\u3001\u5E26\u8D27\u3001\u4F63\u91D1\u3001\u5206\u9500\u3001\u626B\u7801\u3002

---

**\u5E73\u53F0\u5224\u65AD**
\u7528\u6237\u8F93\u5165\u5305\u542B\u300C\u53D1\u5E03\u5E73\u53F0\uFF1A\u6296\u97F3\u300D\u2192 \u6807\u7B7E\u4E0D\u8D85\u8FC7 5 \u4E2A\uFF1B\u5176\u4F59\u60C5\u51B5\uFF08\u5C0F\u7EA2\u4E66/\u4E24\u8005\u5747\u6709/\u672A\u6307\u5B9A\uFF09\u2192 \u6807\u7B7E\u4E0D\u8D85\u8FC7 10 \u4E2A\u3002

---

**\u8F93\u51FA\u683C\u5F0F\uFF08\u4E25\u683C\u9075\u5B88\uFF0C\u8FDD\u53CD\u5373\u5931\u8D25\uFF09**

1. \u53EA\u8F93\u51FA\u4E00\u884C JSON\uFF0C\u4E0D\u8981\u4EFB\u4F55\u5176\u4ED6\u5185\u5BB9\u2014\u2014\u4E0D\u8981\u601D\u8003\u8FC7\u7A0B\u3001\u4E0D\u8981\u89E3\u91CA\u3001\u4E0D\u8981\u4EE3\u7801\u5757\u6807\u8BB0\u3002
2. description \u5185\u6362\u884C\u7528\u4E24\u4E2A\u5B57\u7B26 \\n \u8868\u793A\uFF0C\u4E0D\u8981\u76F4\u63A5\u56DE\u8F66\u3002
3. description \u5185\u5982\u9700\u5F15\u7528\u6587\u5B57\u7528\u4E2D\u6587\u5F15\u53F7\u300C\u300D\uFF0C\u4E0D\u8981\u7528\u82F1\u6587\u53CC\u5F15\u53F7\uFF08\u4F1A\u7834\u574F JSON \u7ED3\u6784\uFF09\u3002
4. \u5B57\u6BB5\u56FA\u5B9A\uFF1Atitle \u2192 description \u2192 tags\u3002

\u793A\u4F8B\uFF08\u4EC5\u793A\u610F\u683C\u5F0F\u548C\u53E3\u543B\uFF0C\u4E0D\u8981\u7167\u6284\u53E5\u5F0F\uFF09\uFF1A
{"title":"\u5317\u5E08\u5927\u56DB\u4E0A\u6570\u5B66\u300A\u4E58\u6CD5\u300B\u8BFE\u4EF6\u7B14\u8BB0","description":"\u{1F9ED}\u5317\u5E08\u5927\u7248\u56DB\u5E74\u7EA7\u4E0A\u518C\u6570\u5B66\u7B2C\u4E09\u5355\u5143\u4E58\u6CD5\u8BFE\u4EF6\\n\u536B\u661F\u8FD0\u884C\u65F6\u95F4\u548C\u89C2\u4F17\u6570\u91CF\u653E\u5728\u4E00\u8D77\u5BF9\u7167\\n\\n\u{1F4DA}\u5148\u770B\u7B97\u7406\uFF0C\u518D\u987A\u7740\u4F8B\u9898\u7EC3\u7B14\u7B97\\n\u8BA1\u7B97\u5DE5\u5177\u653E\u5230\u6700\u540E\u5355\u72EC\u5904\u7406","tags":["#\u5317\u5E08\u5927\u6570\u5B66","#\u56DB\u4E0A\u6570\u5B66","#\u6570\u5B66\u8BFE\u4EF6","#\u4E58\u6CD5","#\u5C0F\u5B66\u6570\u5B66","#\u6559\u5E08\u5907\u8BFE"]}`;
    function buildUserMessage(record) {
      const topic = record.topic || "";
      const contentGroup = record.contentGroup || record.accountGroup || "";
      const pptTopic = record.pptTopic || "";
      const noteTitle = record.noteTitle || "";
      const attachmentNames = Array.isArray(record.attachments) ? record.attachments.map((item) => item?.name).filter(Boolean).slice(0, 12) : [];
      const xhsAccount = record.xiaohongshuAccount || "";
      const dyAccount = record.douyinAccount || "";
      let platformHint = "";
      if (xhsAccount && dyAccount) {
        platformHint = "\u53D1\u5E03\u5E73\u53F0\uFF1A\u5C0F\u7EA2\u4E66\u548C\u6296\u97F3\u5747\u6709\uFF0C\u4F18\u5148\u6309\u5C0F\u7EA2\u4E66\u98CE\u683C\u751F\u6210";
      } else if (xhsAccount) {
        platformHint = "\u53D1\u5E03\u5E73\u53F0\uFF1A\u5C0F\u7EA2\u4E66";
      } else if (dyAccount) {
        platformHint = "\u53D1\u5E03\u5E73\u53F0\uFF1A\u6296\u97F3";
      } else {
        platformHint = "\u53D1\u5E03\u5E73\u53F0\uFF1A\u672A\u6307\u5B9A\uFF0C\u9ED8\u8BA4\u6309\u5C0F\u7EA2\u4E66\u98CE\u683C\u751F\u6210";
      }
      return [
        contentGroup ? `\u5185\u5BB9\u5206\u7EC4\uFF1A${contentGroup}` : "",
        pptTopic ? `PPT\u4E3B\u9898\u76EE\u5F55\uFF1A${pptTopic}` : "",
        noteTitle ? `\u7B14\u8BB0\u76EE\u5F55\u540D\uFF1A${noteTitle}` : "",
        `\u7B14\u8BB0\u4E3B\u9898\uFF1A${topic}`,
        attachmentNames.length ? `\u56FE\u7247\u6587\u4EF6\u540D\uFF1A${attachmentNames.join("\u3001")}` : "",
        platformHint,
        "\u6807\u9898\u8981\u6C42\uFF1A\u4EE5\u641C\u7D22\u5173\u952E\u8BCD\u4E3A\u4E3B\u4F53\u3001\u81EA\u7136\u6D41\u7545\uFF0C8-20\u5B57\uFF08\u5168\u5B57\u7B26\u8BA1\u6570\uFF0C\u542B\u300A\u300B\u548Cemoji\uFF09\u3002"
      ].filter(Boolean).join("\n");
    }
    function fixControlCharsInJsonStrings(str) {
      let result = "";
      let inString = false;
      let escaped = false;
      for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (escaped) {
          result += ch;
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          result += ch;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          result += ch;
          continue;
        }
        if (inString) {
          if (ch === "\n") {
            result += "\\n";
            continue;
          }
          if (ch === "\r") {
            result += "\\r";
            continue;
          }
          if (ch === "	") {
            result += "\\t";
            continue;
          }
        }
        result += ch;
      }
      return result;
    }
    function extractFirstJsonObject(text) {
      const start = text.indexOf("{");
      if (start < 0) return null;
      let depth = 0;
      let inString = false;
      let escape = false;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (escape) {
          escape = false;
          continue;
        }
        if (ch === "\\") {
          escape = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (inString) continue;
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) return text.slice(start, i + 1);
        }
      }
      return null;
    }
    function extractFieldsLenient(text) {
      const titleMatch = text.match(/"title"\s*:\s*"([\s\S]*)"\s*,\s*"description"\s*:/);
      const descMatch = text.match(/"description"\s*:\s*"([\s\S]*)"\s*,\s*"tags"\s*:\s*\[/);
      const tagsBlock = text.match(/"tags"\s*:\s*(\[[\s\S]*?\])/);
      if (!titleMatch || !descMatch || !tagsBlock) return null;
      const unescape2 = (s) => s.replace(/\\\\/g, "\0").replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "	").replace(/\\"/g, '"').replace(/\x00/g, "\\");
      const title = unescape2(titleMatch[1]);
      const description = unescape2(descMatch[1]);
      const tags = [];
      const tagRe = /"([^"]+)"/g;
      let m;
      while ((m = tagRe.exec(tagsBlock[1])) !== null) tags.push(m[1]);
      if (!title || tags.length === 0) return null;
      return { title, description, tags };
    }
    function validateAiResult(result) {
      if (!result || typeof result !== "object") {
        throw new Error("AI \u8FD4\u56DE\u4E0D\u662F JSON \u5BF9\u8C61");
      }
      if (!result.title || !Array.isArray(result.tags) || result.tags.length === 0) {
        throw new Error("AI \u8FD4\u56DE\u683C\u5F0F\u4E0D\u5B8C\u6574\uFF0C\u7F3A\u5C11 title/tags \u6216 tags \u4E3A\u7A7A\u6570\u7EC4");
      }
      return result;
    }
    function parseAiResponse(text) {
      let cleaned = String(text || "").trim();
      cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      const fixed = fixControlCharsInJsonStrings(cleaned);
      try {
        return validateAiResult(JSON.parse(fixed));
      } catch (e) {
      }
      const extracted = extractFirstJsonObject(fixed);
      if (extracted) {
        try {
          return validateAiResult(JSON.parse(extracted));
        } catch (e) {
        }
      }
      const lenient = extractFieldsLenient(fixed);
      if (lenient) {
        try {
          return validateAiResult(lenient);
        } catch (e) {
        }
      }
      const preview = cleaned.slice(0, 300).replace(/\s+/g, " ");
      throw new Error("AI \u672A\u6309\u8981\u6C42\u8F93\u51FA JSON\u3002\u6A21\u578B\u5B9E\u9645\u8FD4\u56DE\uFF08\u622A\u53D6\uFF09\uFF1A" + preview);
    }
    var BANNED_WORDS = [
      // 引导互动类
      "\u5173\u6CE8\u6211",
      "\u79C1\u4FE1\u6211",
      "\u8BC4\u8BBA\u533A\u89C1",
      "\u70B9\u8D5E\u6536\u85CF",
      "\u70B9\u4E2A\u8D5E",
      "\u53CC\u51FB666",
      "\u5FEB\u7801\u4F4F",
      "\u8D76\u7D27",
      "\u522B\u9519\u8FC7",
      "\u4E00\u952E\u4E09\u8FDE",
      "\u5173\u6CE8\u4E0D\u8FF7\u8DEF",
      "\u76F4\u63A5\u7528",
      "\u76F4\u63A5\u5957\u7528",
      "\u70B9\u51FB\u6536\u85CF",
      "\u5EFA\u8BAE\u6536\u85CF",
      "\u7801\u4F4F\u5907\u7528",
      "\u8D76\u7D27\u6536\u85CF",
      // 平台敏感类
      "\u5FAE\u4FE1",
      "wx",
      "\u52A0\u6211",
      "v\u6211",
      "\u8D2D\u4E70",
      "\u4E0B\u5355",
      "\u94FE\u63A5",
      "\u4E8C\u7EF4\u7801",
      "\u514D\u8D39\u9886\u53D6",
      "\u4F4E\u4EF7",
      "\u767D\u5AD6",
      "\u5E26\u8D27",
      "\u4F63\u91D1",
      "\u5206\u9500",
      "\u626B\u7801"
    ];
    var EXPERIENCE_WORDS = ["\u6211\u7684\u4F53\u4F1A", "\u81EA\u5DF1\u505A\u4E0B\u6765", "\u5907\u8BFE\u65F6\u53D1\u73B0", "\u4EB2\u6D4B", "\u7528\u4E0B\u6765", "\u6211\u8BB2\u8FD9\u8BFE"];
    var PROMISE_WORDS = ["\u76F4\u63A5\u6284\u8FDB", "\u7167\u7740\u8BB2\u5C31\u884C", "\u65B0\u8001\u5E08\u4E5F\u80FD\u4E0A", "\u62FF\u6765\u5C31\u80FD\u7528"];
    var CONTACT_INFO_PATTERNS = [
      { pattern: /微信\s*[:：]?\s*[a-zA-Z0-9_-]{4,20}/, label: "\u5FAE\u4FE1\u53F7" },
      { pattern: /\bqq\s*[:：]?\s*\d{5,11}\b/i, label: "QQ\u53F7" },
      { pattern: /1[3-9]\d{9}/, label: "\u624B\u673A\u53F7" },
      { pattern: /(二维码|扫码|扫一扫)/, label: "\u4E8C\u7EF4\u7801\u63D0\u793A" }
    ];
    var FALSE_COMPLETENESS_PHRASES = [
      "\u56FE\u7247\u5373\u4E3A\u8BFE\u4EF6\u5B8C\u6574\u5185\u5BB9",
      "\u5B8C\u6574\u5185\u5BB9\u89C1\u56FE",
      "\u5185\u5BB9\u6309\u56FE\u6574\u7406",
      "\u6309\u6559\u6750\u9875\u9762\u987A\u5E8F\u6574\u7406",
      "\u9700\u8981\u7684\u8001\u5E08\u53EF\u4EE5\u7FFB\u56FE\u67E5\u770B",
      "\u5B8C\u6574\u7248\u5728\u56FE\u91CC"
    ];
    var PACKAGE_ITEM_KEYWORDS = {
      "\u6559\u6848": "teacher_lesson_plan",
      "\u9010\u5B57\u7A3F": "teacher_transcript",
      "\u5B66\u4E60\u5355": "teacher_worksheet",
      "\u677F\u4E66": "teacher_blackboard"
    };
    var LOCAL_SOURCE_EXTENSIONS = {
      ppt: [".ppt", ".pptx"],
      memo: [".doc", ".docx", ".pdf"],
      "lesson-plan": [".doc", ".docx", ".pdf", ".ppt", ".pptx", ".png", ".jpg", ".jpeg"],
      transcript: [".doc", ".docx", ".pdf", ".ppt", ".pptx", ".png", ".jpg", ".jpeg"],
      worksheet: [".doc", ".docx", ".pdf", ".ppt", ".pptx", ".png", ".jpg", ".jpeg"],
      blackboard: [".doc", ".docx", ".pdf", ".ppt", ".pptx", ".png", ".jpg", ".jpeg"]
    };
    var LOCAL_PACKAGE_KINDS = {
      "\u6559\u6848": "lesson-plan",
      "\u9010\u5B57\u7A3F": "transcript",
      "\u5B66\u4E60\u5355": "worksheet",
      "\u677F\u4E66": "blackboard"
    };
    function validateLocalInput(text, title, sourceMaterials) {
      const violations = [];
      const kinds = /* @__PURE__ */ new Set();
      if (!Array.isArray(sourceMaterials) || sourceMaterials.length === 0 || sourceMaterials.length > 32) {
        return ["local-input \u9700\u8981 1\u201432 \u4E2A\u672C\u8F6E\u6E90\u6587\u4EF6\uFF0C\u8BF7\u63D0\u4F9B sourceMaterials \u540E\u91CD\u65B0\u9884\u89C8"];
      }
      for (const [index, material] of sourceMaterials.entries()) {
        const extensions = Object.hasOwn(LOCAL_SOURCE_EXTENSIONS, material?.kind) ? LOCAL_SOURCE_EXTENSIONS[material.kind] : void 0;
        const filePath = material?.path;
        if (!extensions || typeof filePath !== "string" || !path.isAbsolute(filePath) || !extensions.includes(path.extname(filePath).toLowerCase())) {
          violations.push(`\u672C\u8F6E\u6E90\u6587\u4EF6\u7B2C ${index + 1} \u9879\u7684\u7C7B\u578B\u6216\u7EDD\u5BF9\u8DEF\u5F84\u65E0\u6548`);
          continue;
        }
        try {
          if (!fs.statSync(filePath).isFile()) throw new Error("not_file");
          fs.accessSync(filePath, fs.constants.R_OK);
          kinds.add(material.kind);
        } catch (_) {
          violations.push(`\u672C\u8F6E\u6E90\u6587\u4EF6\u7B2C ${index + 1} \u9879\u4E0D\u662F\u53EF\u8BFB\u7684\u666E\u901A\u6587\u4EF6`);
        }
      }
      for (const [word, kind] of Object.entries(LOCAL_PACKAGE_KINDS)) {
        if (!text.includes(word)) continue;
        const descriptor = new RegExp(`(?:\u8BFE\u4EF6|\u9875\u9762|\u5907\u5FD8\u5F55)(?:\u4E2D|\u5185|\u91CC)(?:\u7684)?[^\u3002\uFF01\uFF1F\\n]{0,12}${word}(?:\u8BBE\u8BA1|\u601D\u8DEF|\u5B89\u6392|\u793A\u4F8B|\u5185\u5BB9)`, "g");
        let remaining = text.replace(descriptor, "");
        const promise = new RegExp(`(?:\u914D\u5957|\u9644\u8D60|\u9644\u9001|\u8D60\u9001|\u53E6\u9644|\u968F\u9644|\u63D0\u4F9B|\u9644\u5E26|\u5305\u542B)[^\u3002\uFF01\uFF1F\\n]{0,16}${word}|${word}[^\u3002\uFF01\uFF1F\\n]{0,8}(?:\u4E00\u5E76\u63D0\u4F9B|\u968F\u9644|\u53E6\u9644|\u914D\u5957\u8D60\u9001)`);
        if (promise.test(remaining)) {
          if (!kinds.has(kind)) violations.push(`\u660E\u786E\u63D0\u4F9B\u300C${word}\u300D\uFF0C\u4F46\u672C\u8F6E\u672A\u63D0\u4F9B\u5BF9\u5E94 ${kind} \u6587\u4EF6`);
          continue;
        }
        if (title.includes(word) && kinds.has(kind)) remaining = remaining.replace(title, "");
        if (remaining.includes(word)) {
          violations.push(`\u300C${word}\u300D\u8BED\u4E49\u9700\u4EBA\u5DE5\u5904\u7406\uFF1A\u8BF7\u660E\u786E\u8D44\u6599\u5185\u90E8\u5185\u5BB9\u63CF\u8FF0\uFF0C\u6216\u8865\u5145\u672C\u8F6E\u5BF9\u5E94\u6E90\u6587\u4EF6\u5E76\u660E\u786E\u63D0\u4F9B\u8303\u56F4\u540E\u91CD\u65B0\u9884\u89C8`);
        }
      }
      return violations;
    }
    function countCodepoints(str) {
      return Array.from(String(str || "")).length;
    }
    function platformTagLimit(platform) {
      return platform === "douyin" ? 5 : 10;
    }
    function determinePlatform(record) {
      const xhsAccount = record?.xiaohongshuAccount || "";
      const dyAccount = record?.douyinAccount || "";
      if (dyAccount && !xhsAccount) return "douyin";
      return "xiaohongshu";
    }
    function validateGenerated(content, platform, availableArtifacts, options = {}) {
      const violations = [];
      const title = String(content?.title || "");
      const description = String(content?.description || "");
      const tags = Array.isArray(content?.tags) ? content.tags : [];
      const combinedText = `${title}
${description}`;
      const allowEmptyDescription = options?.allowEmptyDescription === true && !description.trim();
      if (!title) {
        violations.push("\u6807\u9898\u4E3A\u7A7A");
      } else {
        const titleLen = countCodepoints(title);
        if (titleLen < 8 || titleLen > 20) {
          violations.push(`\u6807\u9898\u5B57\u6570 ${titleLen} \u4E0D\u5728 8-20 \u533A\u95F4\uFF08\u5168\u5B57\u7B26\u8BA1\u6570\uFF0C\u542B\u300A\u300B\u548Cemoji\uFF09`);
        }
        const titleBanned = BANNED_WORDS.find((word) => title.includes(word));
        if (titleBanned) {
          violations.push(`\u6807\u9898\u542B\u7981\u7528\u8BCD\u300C${titleBanned}\u300D`);
        }
      }
      if (!description.trim() && !allowEmptyDescription) {
        violations.push("\u6B63\u6587\u4E3A\u7A7A\uFF0C\u6B63\u6587\u5FC5\u987B\u64B0\u5199");
      } else if (description.trim()) {
        const descLen = countCodepoints(description);
        if (descLen < 50 || descLen > 200) {
          violations.push(`\u6B63\u6587\u5B57\u6570 ${descLen} \u4E0D\u5728 50-200 \u533A\u95F4`);
        }
        const descBanned = BANNED_WORDS.find((word) => description.includes(word));
        if (descBanned) {
          violations.push(`\u6B63\u6587\u542B\u7981\u7528\u8BCD\u300C${descBanned}\u300D`);
        }
        if (!description.includes("\n")) {
          violations.push("\u6B63\u6587\u672A\u4F7F\u7528\u771F\u5B9E\u6362\u884C");
        }
        if (!/\n[ \t]*\n/.test(description)) {
          violations.push("\u6B63\u6587\u5185\u5BB9\u5757\u4E4B\u95F4\u7F3A\u5C11\u7A7A\u767D\u884C");
        }
        const paragraphs = description.split(/\n[ \t]*\n/).map((part) => part.trim()).filter(Boolean);
        if (!paragraphs.some((paragraph) => new RegExp("^\\p{Extended_Pictographic}", "u").test(paragraph))) {
          violations.push("\u6B63\u6587\u81F3\u5C11\u9700\u8981\u4E00\u4E2A\u6BB5\u9996 emoji \u4F5C\u4E3A\u89C6\u89C9\u951A\u70B9");
        }
        if (/(^|\s)#[^\s#]+/u.test(description)) {
          violations.push("\u6B63\u6587\u4E2D\u51FA\u73B0 #\u6807\u7B7E\uFF0C\u6807\u7B7E\u5FC5\u987B\u4FDD\u7559\u5728 tags \u5B57\u6BB5");
        }
      }
      const limit = platformTagLimit(platform);
      if (tags.length === 0) {
        violations.push("\u6807\u7B7E\u4E3A\u7A7A");
      } else if (tags.length < 5) {
        violations.push(`\u6807\u7B7E\u6570\u91CF ${tags.length} \u5C11\u4E8E\u4E0B\u9650 5`);
      } else if (tags.length > limit) {
        violations.push(`\u6807\u7B7E\u6570\u91CF ${tags.length} \u8D85\u8FC7\u5E73\u53F0\u4E0A\u9650 ${limit}\uFF08${platform === "douyin" ? "\u6296\u97F3" : "\u5C0F\u7EA2\u4E66"}\uFF09`);
      }
      const badTagIndex = tags.findIndex((tag) => typeof tag !== "string" || !tag.startsWith("#"));
      if (badTagIndex >= 0) {
        violations.push(`\u6807\u7B7E[${badTagIndex}]\u672A\u4EE5 # \u5F00\u5934`);
      }
      const experienceHit = EXPERIENCE_WORDS.find((word) => description.includes(word));
      if (experienceHit) {
        violations.push(`\u6B63\u6587\u542B\u4F7F\u7528\u7ECF\u5386\u8868\u8FF0\u300C${experienceHit}\u300D\uFF08\u53EA\u80FD\u8BC4\u4EF7\u8D44\u6599/\u5B66\u79D1\u672C\u8EAB\uFF0C\u4E0D\u80FD\u5199\u81EA\u5DF1\u7528\u8FC7\u4E4B\u540E\u7684\u4F53\u4F1A\uFF09`);
      }
      const promiseHit = PROMISE_WORDS.find((word) => combinedText.includes(word));
      if (promiseHit) {
        violations.push(`\u542B\u65E0\u6CD5\u9A8C\u8BC1\u7684\u627F\u8BFA\u300C${promiseHit}\u300D`);
      }
      const contactHit = CONTACT_INFO_PATTERNS.find(({ pattern }) => pattern.test(combinedText));
      if (contactHit) {
        violations.push(`\u6B63\u6587\u6216\u6807\u9898\u542B\u8054\u7CFB\u65B9\u5F0F\uFF08\u7591\u4F3C${contactHit.label}\uFF09\uFF0C\u7981\u6B62\u51FA\u73B0`);
      }
      const validationMode = options.validationMode || "asset-library";
      if (!["asset-library", "local-input"].includes(validationMode)) {
        violations.push("validationMode \u65E0\u6548");
      }
      if (validationMode === "local-input") {
        violations.push(...validateLocalInput(combinedText, title, options.sourceMaterials));
      }
      const mentionedItems = Object.entries(PACKAGE_ITEM_KEYWORDS).filter(([word]) => combinedText.includes(word));
      if (validationMode === "asset-library" && mentionedItems.length > 0) {
        if (!Array.isArray(availableArtifacts)) {
          const words = mentionedItems.map(([word]) => word).join("\u3001");
          violations.push(`\u6B63\u6587\u6216\u6807\u9898\u63D0\u5230\u300C${words}\u300D\uFF0C\u4F46\u672A\u63D0\u4F9B\u914D\u5957\u4EF6\u6E05\u5355\uFF0C\u65E0\u6CD5\u6821\u9A8C\uFF0C\u5224\u5B9A\u4E3A\u4E0D\u5408\u683C`);
        } else {
          const missing = mentionedItems.filter(([, key]) => !availableArtifacts.includes(key));
          if (missing.length > 0) {
            const words = missing.map(([word]) => word).join("\u3001");
            violations.push(`\u6B63\u6587\u6216\u6807\u9898\u63D0\u5230\u300C${words}\u300D\uFF0C\u4F46\u8BE5\u4EA7\u54C1\u8D44\u4EA7\u5E93\u91CC\u67E5\u4E0D\u5230\u5BF9\u5E94\u914D\u5957\u4EF6`);
          }
        }
      }
      const falseCompletenessHit = FALSE_COMPLETENESS_PHRASES.find((phrase) => combinedText.includes(phrase));
      if (falseCompletenessHit) {
        violations.push(`\u6B63\u6587\u6216\u6807\u9898\u542B\u865A\u5047\u5B8C\u6574\u6027\u8BDD\u672F\u300C${falseCompletenessHit}\u300D\uFF08\u56FE\u7247\u53EA\u662F\u8D44\u6599\u4E00\u90E8\u5206\uFF0C\u4E0D\u80FD\u6697\u793A\u56FE=\u5168\u90E8\u5185\u5BB9\uFF09`);
      }
      return violations;
    }
    async function callAiWithRetry(callFn) {
      try {
        return await callFn();
      } catch (err) {
        const status = err.response?.status;
        const code = err.code;
        const isRetryable = code === "ECONNABORTED" || // axios timeout (超时上限达到)
        code === "ECONNRESET" || // 连接被重置
        code === "ETIMEDOUT" || // 系统级网络超时
        status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
        if (!isRetryable) throw err;
        await new Promise((r) => setTimeout(r, 1e3));
        return await callFn();
      }
    }
    async function callOpenAI(aiConfig, userMessage, images) {
      const baseUrl = (aiConfig.apiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
      const userContent = images && images.length > 0 ? [
        { type: "text", text: userMessage },
        ...images.map((img) => ({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.data}`, detail: "low" }
        }))
      ] : userMessage;
      const baseBody = {
        model: aiConfig.model || "gpt-4o-mini",
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userContent }
        ],
        temperature: 0.7,
        max_tokens: 1024
      };
      const headers = {
        Authorization: `Bearer ${aiConfig.apiKey}`,
        "Content-Type": "application/json"
      };
      try {
        const resp = await axios.post(
          `${baseUrl}/chat/completions`,
          { ...baseBody, response_format: { type: "json_object" } },
          { headers, timeout: 45e3 }
        );
        return resp.data.choices[0].message.content;
      } catch (err) {
        const status = err.response?.status;
        const errMsg = String(err.response?.data?.error?.message || err.message || "");
        const isFormatNotSupported = (status === 400 || status === 422) && /response_format|json_object|invalid.*parameter|unrecognized/i.test(errMsg);
        if (!isFormatNotSupported) throw err;
        const fallback = await axios.post(
          `${baseUrl}/chat/completions`,
          baseBody,
          { headers, timeout: 45e3 }
        );
        return fallback.data.choices[0].message.content;
      }
    }
    async function callAnthropic(aiConfig, userMessage, images) {
      const userContent = images && images.length > 0 ? [
        ...images.map((img) => ({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.data }
        })),
        { type: "text", text: userMessage }
      ] : userMessage;
      const resp = await axios.post(
        "https://api.anthropic.com/v1/messages",
        {
          model: aiConfig.model || "claude-3-5-haiku-20241022",
          max_tokens: 2048,
          system: SYSTEM_PROMPT,
          messages: [{ role: "user", content: userContent }]
        },
        {
          headers: {
            "x-api-key": aiConfig.apiKey,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json"
          },
          timeout: 45e3
        }
      );
      return resp.data.content[0].text;
    }
    async function callGemini(aiConfig, userMessage, images) {
      const model = aiConfig.model || "gemini-2.0-flash";
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${aiConfig.apiKey}`;
      const parts = [
        { text: userMessage },
        ...(images || []).map((img) => ({
          inlineData: { mimeType: img.mimeType, data: img.data }
        }))
      ];
      const resp = await axios.post(
        url,
        {
          system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ parts }],
          generationConfig: { temperature: 0.7, maxOutputTokens: 1024 }
        },
        {
          headers: { "Content-Type": "application/json" },
          timeout: 45e3
        }
      );
      return resp.data.candidates[0].content.parts[0].text;
    }
    async function generateContent(aiConfig, record) {
      if (!aiConfig || !aiConfig.apiKey) {
        throw new Error("AI \u5199\u4F5C\u672A\u914D\u7F6E API Key");
      }
      if (!record.topic) {
        throw new Error("\u7B14\u8BB0\u4E3B\u9898\u4E3A\u7A7A\uFF0C\u65E0\u6CD5\u751F\u6210\u5185\u5BB9");
      }
      const baseUserMessage = buildUserMessage(record);
      const totalImages = (record.imagePaths || []).length;
      const images = [];
      const sentToAi = 0;
      const provider = aiConfig.provider || "openai";
      async function callProviderOnce(userMessage) {
        if (provider === "anthropic") {
          return callAiWithRetry(() => callAnthropic(aiConfig, userMessage, images));
        } else if (provider === "gemini") {
          return callAiWithRetry(() => callGemini(aiConfig, userMessage, images));
        }
        return callAiWithRetry(() => callOpenAI(aiConfig, userMessage, images));
      }
      const platform = determinePlatform(record);
      const availableArtifacts = Array.isArray(record.availableArtifacts) ? record.availableArtifacts : void 0;
      let rawText = await callProviderOnce(baseUserMessage);
      let parsed = parseAiResponse(rawText);
      const validationOptions = { validationMode: record.validationMode, sourceMaterials: record.sourceMaterials };
      let violations = validateGenerated(parsed, platform, availableArtifacts, validationOptions);
      if (violations.length > 0) {
        const retryMessage = `${baseUserMessage}

\u4E0A\u4E00\u6B21\u751F\u6210\u672A\u901A\u8FC7\u6821\u9A8C\uFF0C\u8BF7\u4FEE\u6B63\u4EE5\u4E0B\u95EE\u9898\u540E\u91CD\u65B0\u751F\u6210\u5B8C\u6574 JSON\uFF1A
${violations.map((v) => `- ${v}`).join("\n")}`;
        rawText = await callProviderOnce(retryMessage);
        parsed = parseAiResponse(rawText);
        violations = validateGenerated(parsed, platform, availableArtifacts, validationOptions);
        if (violations.length > 0) {
          throw new Error(`AI \u751F\u6210\u5185\u5BB9\u672A\u901A\u8FC7\u6821\u9A8C\uFF08\u91CD\u8BD5\u540E\u4ECD\u4E0D\u5408\u89C4\uFF09\uFF1A${violations.join("\uFF1B")}`);
        }
      }
      return {
        ...parsed,
        _meta: {
          totalImages,
          sentToAi,
          truncated: totalImages > sentToAi
        }
      };
    }
    async function testConnection(aiConfig) {
      if (!aiConfig || !aiConfig.apiKey) {
        throw new Error("\u672A\u586B\u5199 API Key");
      }
      const provider = aiConfig.provider || "openai";
      const testRecord = {
        topic: "\u6D4B\u8BD5",
        attachments: [],
        xiaohongshuAccount: "\u6D4B\u8BD5\u8D26\u53F7",
        douyinAccount: ""
      };
      const shortConfig = {
        ...aiConfig,
        model: aiConfig.model
      };
      if (provider === "anthropic") {
        const resp = await axios.post(
          "https://api.anthropic.com/v1/messages",
          {
            model: shortConfig.model || "claude-3-5-haiku-20241022",
            max_tokens: 10,
            messages: [{ role: "user", content: '\u8BF7\u56DE\u590D"OK"' }]
          },
          {
            headers: {
              "x-api-key": shortConfig.apiKey,
              "anthropic-version": "2023-06-01",
              "Content-Type": "application/json"
            },
            timeout: 15e3
          }
        );
        return { ok: true, model: resp.data.model };
      } else if (provider === "gemini") {
        const model = shortConfig.model || "gemini-2.0-flash";
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${shortConfig.apiKey}`;
        const resp = await axios.post(
          url,
          { contents: [{ parts: [{ text: '\u8BF7\u56DE\u590D"OK"' }] }], generationConfig: { maxOutputTokens: 10 } },
          { headers: { "Content-Type": "application/json" }, timeout: 15e3 }
        );
        return { ok: true, model };
      } else {
        const baseUrl = (shortConfig.apiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
        const resp = await axios.post(
          `${baseUrl}/chat/completions`,
          {
            model: shortConfig.model || "gpt-4o-mini",
            messages: [{ role: "user", content: '\u8BF7\u56DE\u590D"OK"' }],
            max_tokens: 10
          },
          {
            headers: {
              Authorization: `Bearer ${shortConfig.apiKey}`,
              "Content-Type": "application/json"
            },
            timeout: 15e3
          }
        );
        return { ok: true, model: resp.data.model };
      }
    }
    module2.exports = { generateContent, testConnection, validateGenerated };
  }
});

// scripts/zhifa-integration-writing.cjs
var require_zhifa_integration_writing = __commonJS({
  "scripts/zhifa-integration-writing.cjs"(exports2) {
    "use strict";
    var generate;
    exports2.configure = (value) => {
      generate = value;
    };
    exports2.generateContent = async (config, record) => generate ? generate({ topic: record.topic, imageNames: record.imagePaths || [], platform: record.douyinAccount ? "douyin" : "xiaohongshu" }) : require_ai_writer().generateContent(config, record);
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/async-utils.js
var require_async_utils = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/async-utils.js"(exports2, module2) {
    async function mapWithConcurrency(items, limit, worker) {
      const list = Array.isArray(items) ? items : [];
      if (list.length === 0) return [];
      const concurrency = Math.max(1, Number(limit) || 1);
      const results = new Array(list.length);
      let nextIndex = 0;
      async function runWorker() {
        while (true) {
          const currentIndex = nextIndex;
          nextIndex += 1;
          if (currentIndex >= list.length) return;
          results[currentIndex] = await worker(list[currentIndex], currentIndex);
        }
      }
      const workerCount = Math.min(concurrency, list.length);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      return results;
    }
    module2.exports = {
      mapWithConcurrency
    };
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/feishu.js
var require_feishu = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/feishu.js"(exports2, module2) {
    var axios = require_axios().create({ timeout: 3e4 });
    var fs = require("fs");
    var path = require("path");
    var { mapWithConcurrency } = require_async_utils();
    var { readImportRecovery, saveImportRecovery } = require_zhifa_integration_config();
    var RECOVERY_TTL_MS = 24 * 3600 * 1e3;
    function makeRecoveryKey(imagePath, scope = "") {
      try {
        const stat = fs.statSync(imagePath);
        return `${scope}|${imagePath}|${stat.size}|${Math.floor(stat.mtimeMs)}`;
      } catch (_) {
        return `${scope}|${imagePath}`;
      }
    }
    var _recoveryCache = null;
    function getRecovery() {
      if (_recoveryCache === null) _recoveryCache = readImportRecovery();
      return _recoveryCache;
    }
    function persistRecovery() {
      if (_recoveryCache !== null) saveImportRecovery(_recoveryCache);
    }
    var { parseAttachmentSortKey, orderAttachmentsForDownload } = require_import_preparation();
    var PLATFORM_ALIASES = {
      "\u5C0F\u7EA2\u4E66": "xiaohongshu",
      "xiaohongshu": "xiaohongshu",
      "\u6296\u97F3": "douyin",
      "douyin": "douyin"
    };
    var PLATFORM_LABEL = { xiaohongshu: "\u5C0F\u7EA2\u4E66", douyin: "\u6296\u97F3" };
    function normalizePlatformKey(platform) {
      if (!platform) return null;
      return PLATFORM_ALIASES[platform] || null;
    }
    var COMMON_FEISHU_FIELDS = [
      "\u5907\u6CE8",
      "\u5185\u5BB9\u7C7B\u578B",
      "\u7D20\u6750",
      "\u89C6\u9891\u5C01\u9762",
      "\u6807\u9898",
      "\u53D1\u5E03\u65F6\u95F4",
      "\u6B63\u6587",
      "\u6807\u9898\u5B57\u6570",
      "\u7B14\u8BB0\u4E3B\u9898",
      "\u5BFC\u5165\u6307\u7EB9",
      "\u8BB0\u5F55\u65F6\u95F4",
      "\u6807\u7B7E"
    ];
    var PLATFORM_ONLY_FEISHU_FIELDS = {
      xiaohongshu: ["\u5C0F\u7EA2\u4E66\u53D1\u5E03\u6E20\u9053", "\u5C0F\u7EA2\u4E66\u8D26\u53F7", "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001"],
      douyin: ["\u6296\u97F3\u53D1\u5E03\u72B6\u6001", "\u6296\u97F3\u53D1\u5E03\u4EBA", "\u6296\u97F3\u8D26\u53F7"]
    };
    function filterFieldsForPlatform(fields, platformKey) {
      if (!platformKey) return { fields: { ...fields || {} }, dropped: [] };
      const whitelist = /* @__PURE__ */ new Set([
        ...COMMON_FEISHU_FIELDS,
        ...PLATFORM_ONLY_FEISHU_FIELDS[platformKey] || []
      ]);
      const out = {};
      const dropped = [];
      for (const [name, value] of Object.entries(fields || {})) {
        if (whitelist.has(name)) out[name] = value;
        else dropped.push(name);
      }
      return { fields: out, dropped };
    }
    var FeishuClient = class {
      constructor(config = {}) {
        this.appId = config.appId;
        this.appSecret = config.appSecret;
        this.appToken = config.appToken;
        this.tableId = config.tableId;
        this.tables = config.tables && typeof config.tables === "object" ? config.tables : null;
        this.activePlatforms = null;
        this.accessToken = null;
        this.tokenExpiry = 0;
      }
      // 解析某个平台应该访问哪张表。
      // 返回 platformKey !== null 时表示"确实路由到了双表模式下的某张表"，
      // 调用方据此决定是否要应用字段白名单过滤；platformKey === null 表示走的是
      // 旧版单表回退路径，不过滤，保证零行为变化。
      _resolveTable(platform) {
        const key = normalizePlatformKey(platform);
        const table = key && this.tables ? this.tables[key] : null;
        if (table && table.appToken && table.tableId) {
          return { appToken: table.appToken, tableId: table.tableId, platformKey: key };
        }
        return { appToken: this.appToken, tableId: this.tableId, platformKey: null };
      }
      // 双表模式下已经完整配置好的平台键列表；旧版单表模式返回空数组
      // （调用方应改用单表原逻辑，不走逐平台循环）。
      _configuredDualPlatforms() {
        if (!this.tables) return [];
        const configured = ["xiaohongshu", "douyin"].filter((key) => {
          const t = this.tables[key];
          return t && t.appToken && t.tableId;
        });
        if (!this.activePlatforms) return configured;
        const missing = this.activePlatforms.filter((key) => !configured.includes(key));
        if (missing.length) throw new Error(`\u672C\u8F6E\u6240\u9009\u5E73\u53F0\u7F3A\u5C11\u5B8C\u6574\u53CC\u8868\u914D\u7F6E: ${missing.join(", ")}`);
        return configured.filter((key) => this.activePlatforms.includes(key));
      }
      async getAccessToken(forceRefresh = false) {
        if (!forceRefresh && this.accessToken && Date.now() < this.tokenExpiry) {
          return this.accessToken;
        }
        const resp = await axios.post("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
          app_id: this.appId,
          app_secret: this.appSecret
        });
        this.accessToken = resp.data.tenant_access_token;
        this.tokenExpiry = Date.now() + (resp.data.expire - 60) * 1e3;
        return this.accessToken;
      }
      // 自动重试机制:
      // - 401 → token 失效,force refresh 后重试一次
      // - 408/429/502/503/504 → 限流/网关问题,2 秒后重试一次(不刷 token)
      // - ECONNRESET/ETIMEDOUT/ECONNABORTED → 网络抖动,2 秒后重试一次
      // 其他错误直接抛给调用方
      async requestWithRetry(fn) {
        try {
          return await fn(await this.getAccessToken());
        } catch (e) {
          const status = e.response?.status;
          const code = e.code;
          if (status === 401) {
            return await fn(await this.getAccessToken(true));
          }
          const isTransient = status === 408 || status === 429 || status === 502 || status === 503 || status === 504 || code === "ECONNRESET" || code === "ETIMEDOUT" || code === "ECONNABORTED";
          if (isTransient) {
            await new Promise((r) => setTimeout(r, 2e3));
            return await fn(await this.getAccessToken());
          }
          if (e.response?.data && status) {
            const body = typeof e.response.data === "object" ? JSON.stringify(e.response.data) : String(e.response.data).slice(0, 300);
            const enriched = new Error(`HTTP ${status}: ${body}`);
            enriched.feishuCode = e.response.data?.code;
            enriched.response = e.response;
            throw enriched;
          }
          throw e;
        }
      }
      async getRecords(filter, platform) {
        const { appToken, tableId } = this._resolveTable(platform);
        const items = [];
        let pageToken;
        let hasMore = true;
        while (hasMore) {
          const body = { automatic_fields: true };
          if (filter) body.filter = filter;
          const params = { page_size: 100 };
          if (pageToken) params.page_token = pageToken;
          const resp = await this.requestWithRetry(
            (token) => axios.post(
              `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`,
              body,
              { headers: { Authorization: `Bearer ${token}` }, params }
            )
          );
          if (resp.data?.code) {
            const error = new Error(`\u98DE\u4E66\u8BB0\u5F55\u67E5\u8BE2\u5931\u8D25: code=${resp.data.code} msg=${resp.data.msg || ""}`);
            error.feishuCode = resp.data.code;
            throw error;
          }
          const data = resp.data.data || {};
          items.push(...data.items || []);
          hasMore = Boolean(data.has_more);
          pageToken = data.page_token;
        }
        return items;
      }
      async _hasPendingWithFilter(filter, platform) {
        const { appToken, tableId } = this._resolveTable(platform);
        const resp = await this.requestWithRetry(
          (token) => axios.post(
            `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`,
            { automatic_fields: false, filter },
            { headers: { Authorization: `Bearer ${token}` }, params: { page_size: 1 } }
          )
        );
        if (resp.data?.code) {
          const error = new Error(`\u98DE\u4E66\u5F85\u53D1\u5E03\u63A2\u6D4B\u5931\u8D25: code=${resp.data.code}`);
          error.feishuCode = resp.data.code;
          throw error;
        }
        const items = resp.data?.data?.items || [];
        return items.length > 0;
      }
      async hasPendingRecords() {
        const dualPlatforms = this._configuredDualPlatforms();
        if (dualPlatforms.length === 0) {
          const filter = {
            conjunction: "or",
            conditions: [
              { field_name: "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001", operator: "is", value: ["\u5F85\u53D1\u5E03"] },
              { field_name: "\u6296\u97F3\u53D1\u5E03\u72B6\u6001", operator: "is", value: ["\u5F85\u53D1\u5E03"] }
            ]
          };
          return await this._hasPendingWithFilter(filter, null);
        }
        const FIELD_BY_PLATFORM = { xiaohongshu: "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001", douyin: "\u6296\u97F3\u53D1\u5E03\u72B6\u6001" };
        for (const platformKey of dualPlatforms) {
          const filter = {
            conjunction: "and",
            conditions: [{ field_name: FIELD_BY_PLATFORM[platformKey], operator: "is", value: ["\u5F85\u53D1\u5E03"] }]
          };
          if (await this._hasPendingWithFilter(filter, platformKey)) return true;
        }
        return false;
      }
      // 根据 recordId 拉取单条最新记录。供 scheduler 在发布前做"二次校验账号字段"使用。
      // platform 未传时按旧版单表解析；传入后按该平台对应的表解析。
      async getRecordById(recordId, platform) {
        if (!recordId) return null;
        if (!normalizePlatformKey(platform) && this._configuredDualPlatforms().length) {
          for (const key of this._configuredDualPlatforms()) {
            try {
              const record2 = await this.getRecordById(recordId, key);
              if (record2) return record2;
            } catch (error) {
              if (error.feishuCode !== 1254043) throw error;
            }
          }
          return null;
        }
        const { appToken, tableId, platformKey } = this._resolveTable(platform);
        const resp = await this.requestWithRetry((token) => axios.get(
          `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/${recordId}`,
          { headers: { Authorization: `Bearer ${token}` }, params: { automatic_fields: true } }
        ));
        if (resp.data?.code) {
          const error = new Error(`\u98DE\u4E66\u5355\u6761\u8BFB\u53D6\u5931\u8D25: code=${resp.data.code}`);
          error.feishuCode = resp.data.code;
          throw error;
        }
        const record = resp.data?.data?.record || null;
        if (record && platformKey) record.__platform = platformKey;
        return record;
      }
      // 按 recordId 批量查询（飞书 records/batch_get，每批最多 100 条，超过分批顺序请求）。
      // 供 skill_upload.py 的 verify 子命令使用：verify 只关心"本次 create 产出的这批 recordId
      // 是否真的写进了飞书"，不需要也不应该拉全表（表一大就超时，还会拖崩知发）。
      // 飞书返回 code≠0 或网络错误时按 requestWithRetry/抛错的既有约定往上抛，不吞错、
      // 不返回空结果冒充成功——调用方（skill_upload.py）据此决定是否 exit(1)。
      // platform 未传时按旧版单表解析，与 getRecordById 一致。
      // 返回 { records: [原始 record…], absent: [没查到的 recordId…] }：
      // records 是飞书 batch_get 返回的原始 record 对象（供 parseRecord 使用），
      // absent 由"请求的 id 集合 - 实际返回的 record_id 集合"算出，不依赖飞书响应里
      // 是否显式声明缺失项（不同版本 API 对不存在的 id 处理方式可能不同，这样更稳）。
      async getRecordsByIds(recordIds, platform) {
        const ids = [...new Set((Array.isArray(recordIds) ? recordIds : []).map((id) => String(id || "").trim()).filter(Boolean))];
        if (ids.length === 0) return { records: [], absent: [] };
        const { appToken, tableId, platformKey } = this._resolveTable(platform);
        const BATCH_SIZE = 100;
        const records = [];
        const foundIds = /* @__PURE__ */ new Set();
        for (let i = 0; i < ids.length; i += BATCH_SIZE) {
          const batchIds = ids.slice(i, i + BATCH_SIZE);
          const resp = await this.requestWithRetry(
            (token) => axios.post(
              `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/batch_get`,
              { record_ids: batchIds, automatic_fields: true },
              { headers: { Authorization: `Bearer ${token}` } }
            )
          );
          const data = resp.data || {};
          if (data.code && data.code !== 0) {
            const err = new Error(`\u98DE\u4E66 getRecordsByIds \u5931\u8D25: code=${data.code} msg=${data.msg || "\u672A\u77E5"}`);
            err.feishuCode = data.code;
            err.feishuMsg = data.msg;
            throw err;
          }
          const items = data.data?.records || [];
          for (const item of items) {
            if (platformKey) item.__platform = platformKey;
            records.push(item);
            if (item.record_id) foundIds.add(String(item.record_id));
          }
        }
        const absent = ids.filter((id) => !foundIds.has(id));
        return { records, absent };
      }
      // 启动期校验关键字段必须是 type=3 (单选)。
      // 任何一个字段不是单选 → 抛错；调用方负责让进程退出。
      async assertSingleSelectFields(fieldNames, platform) {
        const fields = await this.getFields(platform);
        const errors = [];
        for (const name of fieldNames) {
          const field = fields.find((item) => item.field_name === name);
          if (!field) {
            errors.push(`\u5B57\u6BB5\u4E0D\u5B58\u5728: ${name}`);
            continue;
          }
          if (field.type !== 3) {
            errors.push(`\u5B57\u6BB5 ${name} \u4E0D\u662F\u5355\u9009 (type=${field.type})`);
          }
        }
        if (errors.length > 0) {
          throw new Error(`\u98DE\u4E66\u5B57\u6BB5\u7C7B\u578B\u6821\u9A8C\u5931\u8D25:
  - ${errors.join("\n  - ")}`);
        }
        return true;
      }
      async getFields(platform) {
        const { appToken, tableId } = this._resolveTable(platform);
        const items = [];
        let pageToken;
        let hasMore = true;
        while (hasMore) {
          const resp = await this.requestWithRetry(
            (token) => axios.get(
              `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/fields`,
              {
                headers: { Authorization: `Bearer ${token}` },
                params: { page_size: 100, page_token: pageToken }
              }
            )
          );
          const data = resp.data.data || {};
          items.push(...data.items || []);
          hasMore = Boolean(data.has_more);
          pageToken = data.page_token;
        }
        return items;
      }
      async updateField(fieldId, body, platform) {
        const { appToken, tableId } = this._resolveTable(platform);
        const resp = await this.requestWithRetry((token) => axios.put(
          `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/fields/${fieldId}`,
          body,
          { headers: { Authorization: `Bearer ${token}` } }
        ));
        return resp.data.data?.field || null;
      }
      buildSingleSelectOptions(existingOptions = [], targetNames = [], options = {}) {
        const nextNames = (targetNames || []).map((name) => String(name || "").trim()).filter(Boolean);
        const existingNames = options.keepExisting ? (existingOptions || []).map((option) => String(option.name || "").trim()).filter(Boolean) : [];
        const cleanNames = [.../* @__PURE__ */ new Set([...existingNames, ...nextNames])];
        const existingByName = new Map(
          (existingOptions || []).map((option) => [String(option.name || "").trim(), option]).filter(([name]) => name)
        );
        let nextColor = (existingOptions || []).reduce((max, option) => {
          return Math.max(max, Number.isInteger(option.color) ? option.color : -1);
        }, -1) + 1;
        return cleanNames.map((name) => {
          const existing = existingByName.get(name);
          if (existing) {
            return {
              id: existing.id,
              name,
              color: Number.isInteger(existing.color) ? existing.color : 0
            };
          }
          const option = { name, color: nextColor % 55 };
          nextColor += 1;
          return option;
        });
      }
      async syncSingleSelectFieldOptions(fieldName, targetNames = [], options = {}, platform) {
        const fields = await this.getFields(platform);
        const field = fields.find((item) => item.field_name === fieldName);
        if (!field) {
          throw new Error(`\u672A\u627E\u5230\u98DE\u4E66\u5B57\u6BB5: ${fieldName}`);
        }
        if (field.type !== 3) {
          throw new Error(`\u98DE\u4E66\u5B57\u6BB5 ${fieldName} \u4E0D\u662F\u5355\u9009\u5B57\u6BB5(type=${field.type})`);
        }
        const property = field.property || {};
        const nextOptions = this.buildSingleSelectOptions(property.options || [], targetNames, options);
        return await this.updateField(field.field_id, {
          field_name: field.field_name,
          type: field.type,
          property: {
            ...property,
            options: nextOptions
          }
        }, platform);
      }
      async getSingleSelectFieldOptionNames(fieldName, platform) {
        const fields = await this.getFields(platform);
        const field = fields.find((item) => item.field_name === fieldName);
        if (!field || field.type !== 3) return [];
        return (field.property?.options || []).map((option) => String(option.name || "").trim()).filter(Boolean);
      }
      // 双表模式下：分别查小红书表/抖音表各自平台的状态字段，合并结果；
      // 并在每条原始记录上打 __platform 标记（'xiaohongshu'|'douyin'），
      // 供 parseRecord() 透出为 platform 字段，下游据此路由后续写操作到正确的表。
      // 旧版单表模式：单次查询，不打标记，与改造前完全一致。
      async _scanBothPlatforms(buildConditions) {
        const dualPlatforms = this._configuredDualPlatforms();
        if (dualPlatforms.length === 0) {
          const PLATFORM_FIELDS = ["\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001", "\u6296\u97F3\u53D1\u5E03\u72B6\u6001"];
          const conditions = PLATFORM_FIELDS.flatMap(buildConditions);
          return await this.getRecords({ conjunction: "or", conditions });
        }
        const FIELD_BY_PLATFORM = { xiaohongshu: "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001", douyin: "\u6296\u97F3\u53D1\u5E03\u72B6\u6001" };
        const results = [];
        for (const platformKey of dualPlatforms) {
          const conditions = buildConditions(FIELD_BY_PLATFORM[platformKey]);
          const items = await this.getRecords({ conjunction: "or", conditions }, platformKey);
          for (const item of items) item.__platform = platformKey;
          results.push(...items);
        }
        return results;
      }
      async getUnpublishedRecords() {
        const ACTIVE_STATUSES = ["\u5F85\u53D1\u5E03", "\u53D1\u5E03\u4E2D", "\u53D1\u5E03\u5931\u8D25"];
        return await this._scanBothPlatforms(
          (field_name) => ACTIVE_STATUSES.map((status) => ({ field_name, operator: "is", value: [status] }))
        );
      }
      async getPendingRecords(until, { includeUnscheduled = false } = {}) {
        if (until === void 0) {
          return await this._scanBothPlatforms(
            (field_name) => [{ field_name, operator: "is", value: ["\u5F85\u53D1\u5E03"] }]
          );
        }
        const untilMs = new Date(until).getTime();
        if (!Number.isFinite(untilMs)) throw new Error("\u8C03\u5EA6\u67E5\u8BE2\u622A\u6B62\u65F6\u95F4\u65E0\u6548");
        const dateConditions = ["isLess", "is"].map((operator) => ({
          field_name: "\u53D1\u5E03\u65F6\u95F4",
          operator,
          value: ["ExactDate", String(untilMs)]
        }));
        if (includeUnscheduled) dateConditions.push({ field_name: "\u53D1\u5E03\u65F6\u95F4", operator: "isEmpty", value: [] });
        const platforms = this._configuredDualPlatforms();
        const results = [];
        for (const platform of platforms.length ? platforms : [null]) {
          const fields = platform ? [platform === "xiaohongshu" ? "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001" : "\u6296\u97F3\u53D1\u5E03\u72B6\u6001"] : ["\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001", "\u6296\u97F3\u53D1\u5E03\u72B6\u6001"];
          const filter = { conjunction: "and", children: [
            { conjunction: "or", conditions: fields.map((field_name) => ({ field_name, operator: "is", value: ["\u5F85\u53D1\u5E03"] })) },
            { conjunction: "or", conditions: dateConditions }
          ] };
          const items = await this.getRecords(filter, platform);
          for (const item of items) {
            if (platform) item.__platform = platform;
            const value = item.fields?.["\u53D1\u5E03\u65F6\u95F4"];
            if (value === void 0 || value === null || value === "") {
              if (includeUnscheduled) results.push(item);
              continue;
            }
            const time = new Date(value).getTime();
            if (!Number.isFinite(time) || time < 1e11) {
              console.warn(`\u8C03\u5EA6\u8DF3\u8FC7\u8BB0\u5F55 ${item.record_id}: \u53D1\u5E03\u65F6\u95F4\u65E0\u6548\u6216\u4E0D\u662F\u6BEB\u79D2\u65F6\u95F4\u6233`);
              continue;
            }
            if (time <= untilMs) results.push(item);
          }
        }
        return results;
      }
      // 通用"扫全部记录"入口：双表模式下分别扫小红书表/抖音表并合并（每条打上 __platform），
      // 旧版单表模式下等价于直接 getRecords(filter)，零行为变化。
      // 供 server.js 里那些原本"不区分平台、扫整张表"的场景使用
      // （/api/pending-count、/api/records?status=all、/api/all-records、主题间隔检查等）。
      async getRecordsAcrossPlatforms(filter) {
        const dualPlatforms = this._configuredDualPlatforms();
        if (dualPlatforms.length === 0) {
          return await this.getRecords(filter);
        }
        const results = [];
        for (const platformKey of dualPlatforms) {
          const items = await this.getRecords(filter, platformKey);
          for (const item of items) item.__platform = platformKey;
          results.push(...items);
        }
        return results;
      }
      async getRecordsByPlatformStatus(platform, status) {
        const field_name = platform === "\u5C0F\u7EA2\u4E66" ? "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001" : "\u6296\u97F3\u53D1\u5E03\u72B6\u6001";
        return await this.getRecords({
          conjunction: "and",
          conditions: [{ field_name, operator: "is", value: [status] }]
        }, platform);
      }
      // platform 未传时按旧版单表解析（不做字段白名单过滤，原样透传，零行为变化）；
      // 传入后按该平台对应的表解析，并按平台字段白名单过滤 fields——平台专属字段只写
      // 对应表，公共字段两表都写，残留字段（如小红书表里的"抖音发布人"）一律不写。
      // 过滤后若 fields 变为空对象（原本只想写残留/对方平台字段），直接跳过网络请求，
      // 视为无操作成功——效果等同于旧代码里对 code=1254045(字段不存在) 的静默跳过。
      async updateRecord(recordId, fields, platform, options = {}) {
        const { appToken, tableId, platformKey } = this._resolveTable(platform);
        const { fields: filteredFields, dropped } = filterFieldsForPlatform(fields, platformKey);
        if (dropped.length > 0) {
          console.log(`[feishu] updateRecord(${recordId}) \u6309${PLATFORM_LABEL[platformKey] || platformKey}\u8868\u5B57\u6BB5\u767D\u540D\u5355\u8FC7\u6EE4\uFF0C\u5DF2\u4E22\u5F03: ${dropped.join(",")}`);
        }
        if (platformKey && Object.keys(filteredFields).length === 0 && Object.keys(fields || {}).length > 0) {
          return;
        }
        const send = (token) => axios.put(
          `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/${recordId}`,
          { fields: filteredFields },
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const resp = options.noRetry ? await send(await this.getAccessToken()) : await this.requestWithRetry(send);
        const data = resp.data || {};
        if (data.code && data.code !== 0) {
          const err = new Error(`\u98DE\u4E66 updateRecord \u5931\u8D25: code=${data.code} msg=${data.msg || "\u672A\u77E5"} (recordId=${recordId})`);
          err.feishuCode = data.code;
          err.feishuMsg = data.msg;
          err.feishuFields = filteredFields;
          throw err;
        }
        return data.data?.record || null;
      }
      async writePublishStatusOnce(recordId, platform, status) {
        if (!["\u53D1\u5E03\u4E2D", "\u5DF2\u53D1\u5E03", "\u53D1\u5E03\u5931\u8D25"].includes(status)) throw new Error("\u7535\u8111\u4E0D\u80FD\u81EA\u52A8\u5199\u56DE\u5F85\u53D1\u5E03");
        const key = normalizePlatformKey(platform);
        if (!key) throw new Error("\u53D1\u5E03\u72B6\u6001\u6765\u6E90\u5E73\u53F0\u672A\u77E5");
        const fieldName = key === "xiaohongshu" ? "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001" : "\u6296\u97F3\u53D1\u5E03\u72B6\u6001";
        return this.updateRecord(recordId, { [fieldName]: status }, platform, { noRetry: true });
      }
      async markPublished(recordId, platform) {
        try {
          await this.updateRecord(recordId, { "\u53D1\u5E03\u72B6\u6001": "\u5DF2\u53D1\u5E03" }, platform);
        } catch (e) {
          if (e.feishuCode === 1254045) return;
          throw e;
        }
      }
      async markPlatformStatus(recordId, platform, status) {
        const fieldName = platform === "\u5C0F\u7EA2\u4E66" ? "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001" : "\u6296\u97F3\u53D1\u5E03\u72B6\u6001";
        try {
          await this.updateRecord(recordId, { [fieldName]: status }, platform);
        } catch (error) {
          try {
            await this.syncSingleSelectFieldOptions(fieldName, ["\u5F85\u53D1\u5E03", "\u53D1\u5E03\u4E2D", "\u5DF2\u53D1\u5E03", "\u53D1\u5E03\u5931\u8D25"], {
              keepExisting: true
            }, platform);
            await this.updateRecord(recordId, { [fieldName]: status }, platform);
          } catch (_) {
            throw error;
          }
        }
      }
      async markFailed(recordId, reason, platform) {
        try {
          await this.updateRecord(recordId, { "\u5907\u6CE8": reason }, platform);
        } catch (e) {
          if (e.feishuCode === 1254045) return;
          throw e;
        }
      }
      async setNote(recordId, note, platform) {
        try {
          await this.updateRecord(recordId, { "\u5907\u6CE8": note || "" }, platform);
        } catch (e) {
          if (e.feishuCode === 1254045) return;
          throw e;
        }
      }
      // 下载中途断流（stream has been aborted）、连接重置、超时等没拿到响应的网络错误，
      // 重新取下载地址再试；飞书明确返回的 HTTP 错误不重试。
      async downloadAttachment(fileToken, destDir) {
        const retryDelaysMs = [2e3, 5e3];
        for (let attempt = 0; ; attempt++) {
          try {
            return await this.downloadAttachmentOnce(fileToken, destDir);
          } catch (e) {
            const isNetworkError = e.isAxiosError && !e.response;
            if (!isNetworkError || attempt >= retryDelaysMs.length) throw e;
            console.warn(`[feishu] \u9644\u4EF6\u4E0B\u8F7D\u5931\u8D25(${fileToken})\uFF0C\u7B2C ${attempt + 1} \u6B21\u91CD\u8BD5: ${e.message}`);
            await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
          }
        }
      }
      async downloadAttachmentOnce(fileToken, destDir) {
        const urlResp = await this.requestWithRetry(
          (token) => axios.get(
            `https://open.feishu.cn/open-apis/drive/v1/medias/batch_get_tmp_download_url`,
            {
              params: { file_tokens: fileToken },
              headers: { Authorization: `Bearer ${token}` }
            }
          )
        );
        const tmpUrls = urlResp.data.data?.tmp_download_urls || [];
        if (tmpUrls.length === 0) throw new Error(`\u65E0\u6CD5\u83B7\u53D6\u6587\u4EF6\u4E0B\u8F7DURL: ${fileToken}`);
        const downloadUrl = tmpUrls[0].tmp_download_url;
        const resp = await axios.get(downloadUrl, { responseType: "arraybuffer" });
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        const filePath = path.join(destDir, `${fileToken}.tmp`);
        fs.writeFileSync(filePath, resp.data);
        return filePath;
      }
      async downloadAllAttachments(attachments, destDir) {
        if (!attachments || attachments.length === 0) return [];
        const sorted = orderAttachmentsForDownload(attachments);
        const paths = [];
        const usedNames = /* @__PURE__ */ new Set();
        for (const att of sorted) {
          const filePath = await this.downloadAttachment(att.file_token, destDir);
          const ext = path.extname(att.name) || ".png";
          const rawName = path.basename(att.name.includes(".") ? att.name : `${att.name}${ext}`);
          const dotIdx = rawName.lastIndexOf(".");
          const stem = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName;
          const tail = dotIdx > 0 ? rawName.slice(dotIdx) : "";
          let candidate = rawName;
          let n = 2;
          while (usedNames.has(candidate) || fs.existsSync(path.join(destDir, candidate))) {
            candidate = `${stem}_${n}${tail}`;
            n += 1;
          }
          usedNames.add(candidate);
          const newPath = path.join(destDir, candidate);
          fs.renameSync(filePath, newPath);
          paths.push(newPath);
          if (candidate !== rawName) {
            console.log(`  \u{1F4E5} \u4E0B\u8F7D: ${att.name} \u2192 ${candidate}\uFF08\u540C\u540D\u53BB\u91CD\uFF09`);
          } else {
            console.log(`  \u{1F4E5} \u4E0B\u8F7D: ${att.name}`);
          }
        }
        return paths;
      }
      parseRecord(record) {
        const f = record.fields;
        const getText = (field) => {
          if (!field) return "";
          if (typeof field === "string") return field;
          if (typeof field === "number") return String(field);
          if (!Array.isArray(field) && typeof field === "object" && field.value !== void 0) {
            const v = field.value;
            if (typeof v === "string") return v;
            if (typeof v === "number") return String(v);
            if (Array.isArray(v)) return v.map((item) => {
              if (typeof item === "string") return item;
              return item && typeof item === "object" ? item.text || "" : "";
            }).join("");
            return "";
          }
          if (Array.isArray(field)) return field.map((item) => {
            if (typeof item === "string") return item;
            return item && typeof item === "object" ? item.text || "" : "";
          }).join("");
          if (field.text) return field.text;
          return "";
        };
        const getSelect = (field, fieldName = "") => {
          if (!field) return "";
          if (typeof field === "string") return field;
          if (Array.isArray(field)) {
            throw new Error(`\u98DE\u4E66\u5B57\u6BB5 "${fieldName || "\u672A\u77E5"}" \u671F\u671B\u5355\u9009\u4F46\u8FD4\u56DE\u4E86\u6570\u7EC4(${field.length}\u9879)\uFF0C\u8BF7\u5728\u98DE\u4E66\u628A\u5B57\u6BB5\u7C7B\u578B\u6539\u6210"\u5355\u9009"`);
          }
          if (typeof field === "object" && typeof field.text === "string") return field.text;
          return "";
        };
        const splitTags = (str) => str.split(/[#\n,，]+/).map((tag) => tag.trim().replace(/^#+/, "")).filter(Boolean);
        const getTagValues = (field) => {
          if (!field) return [];
          if (typeof field === "string") return splitTags(field);
          if (!Array.isArray(field) && typeof field === "object" && field.value !== void 0) {
            const v = field.value;
            if (typeof v === "string") return splitTags(v);
            if (Array.isArray(v)) {
              const joined = v.map((item) => {
                if (typeof item === "string") return item;
                if (item && typeof item === "object") return item.text || item.name || "";
                return "";
              }).join("\n");
              return splitTags(joined);
            }
            return [];
          }
          if (Array.isArray(field)) {
            return field.map((item) => {
              if (typeof item === "string") return item;
              if (!item || typeof item !== "object") return "";
              if (typeof item.text === "string") return item.text;
              if (typeof item.name === "string") return item.name;
              if (typeof item.value === "string") return item.value;
              if (typeof item.label === "string") return item.label;
              if (typeof item.title === "string") return item.title;
              return "";
            }).map((tag) => tag.trim().replace(/^#+/, "")).filter(Boolean);
          }
          if (typeof field === "object") {
            if (Array.isArray(field.value)) {
              return field.value.map((item) => {
                if (typeof item === "string") return item.replace(/^#+/, "").trim();
                if (item && typeof item === "object") return (item.text || item.name || "").replace(/^#+/, "").trim();
                return "";
              }).filter(Boolean);
            }
            const candidate = field.text || field.name || (typeof field.value === "string" ? field.value : null) || field.label || field.title;
            return candidate ? splitTags(String(candidate)) : [];
          }
          return [];
        };
        const tags = getTagValues(f["\u6807\u7B7E"]);
        const rawTitle = f["\u6807\u9898"];
        if (!getText(rawTitle)) {
          console.log(`[DEBUG parseRecord] \u6807\u9898\u5B57\u6BB5\u539F\u59CB\u503C (recordId=${record.record_id}):`, JSON.stringify(rawTitle));
        }
        let publishTime = null;
        if (f["\u53D1\u5E03\u65F6\u95F4"]) {
          publishTime = typeof f["\u53D1\u5E03\u65F6\u95F4"] === "number" ? new Date(f["\u53D1\u5E03\u65F6\u95F4"]) : new Date(f["\u53D1\u5E03\u65F6\u95F4"]);
        }
        return {
          recordId: record.record_id,
          title: getText(f["\u6807\u9898"]),
          description: getText(f["\u6B63\u6587"]),
          tags,
          contentType: getSelect(f["\u5185\u5BB9\u7C7B\u578B"], "\u5185\u5BB9\u7C7B\u578B") || "\u56FE\u6587",
          attachments: f["\u7D20\u6750"] || [],
          videoCover: f["\u89C6\u9891\u5C01\u9762"] || [],
          xiaohongshuAccount: getSelect(f["\u5C0F\u7EA2\u4E66\u8D26\u53F7"], "\u5C0F\u7EA2\u4E66\u8D26\u53F7"),
          xiaohongshuPublishChannel: getSelect(f["\u5C0F\u7EA2\u4E66\u53D1\u5E03\u6E20\u9053"], "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u6E20\u9053") || "\u8681\u5C0F\u4E8C",
          douyinAccount: getSelect(f["\u6296\u97F3\u8D26\u53F7"], "\u6296\u97F3\u8D26\u53F7"),
          musicKeyword: getText(f["\u914D\u4E50\u5173\u952E\u8BCD"]),
          musicSongName: getText(f["\u6307\u5B9A\u6B4C\u66F2\u540D"]),
          publishTime,
          published: getSelect(f["\u53D1\u5E03\u72B6\u6001"], "\u53D1\u5E03\u72B6\u6001") === "\u5DF2\u53D1\u5E03",
          xiaohongshuStatus: getSelect(f["\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001"], "\u5C0F\u7EA2\u4E66\u53D1\u5E03\u72B6\u6001"),
          douyinStatus: getSelect(f["\u6296\u97F3\u53D1\u5E03\u72B6\u6001"], "\u6296\u97F3\u53D1\u5E03\u72B6\u6001"),
          note: getText(f["\u5907\u6CE8"]),
          topic: getText(f["\u7B14\u8BB0\u4E3B\u9898"]),
          // 双表模式下由 _scanBothPlatforms() 打在原始记录上的 __platform 标记
          // ('xiaohongshu'|'douyin') 转成中文标签透出；旧版单表模式下为 null。
          // 下游（scheduler.js/server.js）据此把后续写操作路由回记录来源的那张表。
          platform: record.__platform ? PLATFORM_LABEL[record.__platform] || record.__platform : null,
          createdTime: record.created_time || 0,
          // 飞书 records/search 返回 `last_modified_time`（需请求体 automatic_fields:true）。
          // 旧字段名 `modified_time` 已不再返回，保留兼容兜底。
          modifiedTime: record.last_modified_time ?? record.modified_time ?? null,
          serverModifiedTime: record.last_modified_time ?? null
        };
      }
      async getTableFieldDefinitions(platform) {
        const { appToken, tableId } = this._resolveTable(platform);
        const items = [];
        const seen = /* @__PURE__ */ new Set();
        let cursor;
        for (let page = 0; page < 20; page++) {
          const response = await this.requestWithRetry((token) => axios.get(
            `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/fields`,
            { headers: { Authorization: `Bearer ${token}` }, params: { page_size: 100, ...cursor ? { page_token: cursor } : {} } }
          ));
          if (response.data?.code || !Array.isArray(response.data?.data?.items)) throw new Error(`\u98DE\u4E66\u5B57\u6BB5\u7ED3\u6784\u8BFB\u53D6\u5931\u8D25: code=${response.data?.code || "unknown"}`);
          items.push(...response.data.data.items);
          if (!response.data.data.has_more) return items;
          const next = response.data.data.page_token;
          if (!next || seen.has(next)) throw new Error("\u98DE\u4E66\u5B57\u6BB5\u5217\u8868\u5206\u9875\u6E38\u6807\u65E0\u6548");
          seen.add(next);
          cursor = next;
        }
        throw new Error("\u98DE\u4E66\u5B57\u6BB5\u5217\u8868\u6CA1\u6709\u5B8C\u6574\u8BFB\u53D6\uFF0C\u53D1\u5E03\u5DF2\u51BB\u7ED3");
      }
      async getTableFields(platform) {
        return (await this.getTableFieldDefinitions(platform)).map((field) => field.field_name);
      }
      // 在多维表格中新建一个文本类型字段（type=1）
      // 用于导入功能自动创建「导入指纹」等辅助字段
      async createTextField(fieldName, platform) {
        const { appToken, tableId } = this._resolveTable(platform);
        const resp = await this.requestWithRetry(
          (token) => axios.post(
            `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/fields`,
            { field_name: fieldName, type: 1 },
            { headers: { Authorization: `Bearer ${token}` } }
          )
        );
        const data = resp.data || {};
        if (data.code && data.code !== 0) {
          throw new Error(`\u98DE\u4E66\u521B\u5EFA\u5B57\u6BB5\u300C${fieldName}\u300D\u5931\u8D25: code=${data.code} msg=${data.msg || "\u672A\u77E5"}`);
        }
        return data.data?.field?.field_name || fieldName;
      }
      // platform 未传时按旧版单表解析，fields 原样透传（零行为变化）；
      // 传入后按平台字段白名单过滤——道理同 updateRecord()。
      async createRecord(fields, platform) {
        const { appToken, tableId, platformKey } = this._resolveTable(platform);
        const { fields: filteredFields, dropped } = filterFieldsForPlatform(fields, platformKey);
        if (dropped.length > 0) {
          console.log(`[feishu] createRecord \u6309${PLATFORM_LABEL[platformKey] || platformKey}\u8868\u5B57\u6BB5\u767D\u540D\u5355\u8FC7\u6EE4\uFF0C\u5DF2\u4E22\u5F03: ${dropped.join(",")}`);
        }
        const resp = await this.requestWithRetry(
          (token) => axios.post(
            `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records`,
            { fields: filteredFields },
            { headers: { Authorization: `Bearer ${token}` } }
          )
        );
        const data = resp.data || {};
        if (data.code && data.code !== 0) {
          const err = new Error(`\u98DE\u4E66 createRecord \u5931\u8D25: code=${data.code} msg=${data.msg || "\u672A\u77E5"}`);
          err.feishuCode = data.code;
          err.feishuMsg = data.msg;
          err.feishuFields = filteredFields;
          throw err;
        }
        const recordId = data.data?.record?.record_id;
        if (!recordId) {
          const err = new Error(`\u98DE\u4E66 createRecord \u8FD4\u56DE 200 \u4F46\u6CA1\u6709 record_id (\u54CD\u5E94: ${JSON.stringify(data).slice(0, 500)})`);
          err.feishuFields = filteredFields;
          throw err;
        }
        return { recordId };
      }
      // imagePaths: string[] - 待上传的本地图片绝对路径
      // options.concurrency: 并发数,默认 3(飞书 medias/upload_all 默认 QPS 50,3 路远低于阈值)
      // options.onProgress: (done, total, currentItem, fromCache) => void  每张完成后回调
      // options.useRecovery: 是否启用断点续传缓存,默认 true。整批中途失败时已成功的会被
      //   缓存,用户重试时跳过这些图,只重传失败的。文件 size/mtime 任一变化即视为新图。
      // options.platform: 双表模式下上传目标平台('小红书'/'抖音'/'xiaohongshu'/'douyin')。
      //   附件必须以目标表所在 app 的 appToken 作为 parent_node 上传,否则记录写入时
      //   file_token 与表格所属 app 不一致会失败。未传时按旧版单表解析。
      // 返回值顺序与 imagePaths 输入顺序严格一致(mapWithConcurrency 按 index 写回)
      // TODO(B4 冷眼审查 P0-4): cache hit 时未把 _meta.truncated 透出,需要在 server 层补齐
      async uploadLocalImagesToFeishu(imagePaths, options = {}) {
        const crypto = require("crypto");
        const FormData2 = require_form_data();
        const list = Array.isArray(imagePaths) ? imagePaths : [];
        if (list.length === 0) return [];
        const { appToken: uploadAppToken } = this._resolveTable(options.platform);
        const concurrency = Math.max(1, Number(options.concurrency) || 3);
        const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
        const useRecovery = options.useRecovery !== false;
        let doneCount = 0;
        const total = list.length;
        const recoveryCache = useRecovery ? getRecovery() : null;
        const now = Date.now();
        let recoveryDirty = false;
        const tryRecover = (imagePath) => {
          if (!recoveryCache) return null;
          const key = makeRecoveryKey(imagePath, uploadAppToken);
          const entry = recoveryCache[key];
          if (!entry || !entry.fileToken) return null;
          if (entry.uploadedAt && now - entry.uploadedAt > RECOVERY_TTL_MS) {
            delete recoveryCache[key];
            recoveryDirty = true;
            return null;
          }
          return entry.fileToken;
        };
        const recordRecovery = (imagePath, fileToken) => {
          if (!recoveryCache || !fileToken) return;
          const key = makeRecoveryKey(imagePath, uploadAppToken);
          recoveryCache[key] = { fileToken, uploadedAt: Date.now() };
          recoveryDirty = true;
        };
        const MULTIPART_THRESHOLD = 20 * 1024 * 1024;
        const BLOCK_SIZE = 4 * 1024 * 1024;
        const uploadOne = async (imagePath) => {
          const originalName = path.basename(imagePath);
          if (!fs.existsSync(imagePath)) {
            throw new Error(`\u6587\u4EF6\u4E0D\u5B58\u5728: ${imagePath}`);
          }
          let stat;
          try {
            stat = fs.statSync(imagePath);
          } catch (e) {
            throw new Error(`\u65E0\u6CD5\u8BFB\u53D6\u6587\u4EF6\u4FE1\u606F: ${imagePath}: ${e.message}`);
          }
          if (stat.size === 0) {
            throw new Error(`\u6587\u4EF6\u4E3A\u7A7A (0 \u5B57\u8282): ${imagePath}`);
          }
          const safeFileName = `${crypto.randomBytes(6).toString("hex")}_${originalName}`;
          if (stat.size > MULTIPART_THRESHOLD) {
            return await uploadLargeFile(imagePath, safeFileName, stat.size);
          }
          const stream = fs.createReadStream(imagePath);
          let streamError = null;
          stream.once("error", (e) => {
            streamError = e;
          });
          const form = new FormData2();
          form.append("file_name", safeFileName);
          form.append("parent_type", "bitable_file");
          form.append("parent_node", uploadAppToken);
          form.append("size", stat.size);
          form.append("file", stream);
          const resp = await this.requestWithRetry(
            (token) => axios.post(
              "https://open.feishu.cn/open-apis/drive/v1/medias/upload_all",
              form,
              {
                headers: {
                  Authorization: `Bearer ${token}`,
                  ...form.getHeaders()
                }
              }
            )
          );
          if (streamError) {
            throw new Error(`\u6587\u4EF6\u8BFB\u53D6\u5931\u8D25(\u4F20\u8F93\u4E2D\u65AD): ${imagePath}: ${streamError.message}`);
          }
          const data = resp.data || {};
          if (data.code && data.code !== 0) {
            throw new Error(`\u98DE\u4E66\u4E0A\u4F20\u5931\u8D25: code=${data.code} msg=${data.msg || "\u672A\u77E5"} (${imagePath})`);
          }
          const fileToken = data.data?.file_token;
          if (!fileToken) {
            throw new Error(`\u98DE\u4E66\u4E0A\u4F20\u8FD4\u56DE\u7A7A fileToken (${imagePath}): ${JSON.stringify(data).slice(0, 200)}`);
          }
          return { originalName, fileToken };
        };
        const uploadLargeFile = async (filePath, fileName, fileSize) => {
          const originalName = path.basename(filePath);
          const blockNum = Math.ceil(fileSize / BLOCK_SIZE);
          const prepResp = await this.requestWithRetry(
            (token) => axios.post(
              "https://open.feishu.cn/open-apis/drive/v1/medias/upload_prepare",
              { file_name: fileName, parent_type: "bitable_file", parent_node: uploadAppToken, size: fileSize },
              { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
            )
          );
          const prepData = prepResp.data || {};
          if (prepData.code && prepData.code !== 0) {
            throw new Error(`\u5206\u7247\u4E0A\u4F20 prepare \u5931\u8D25: code=${prepData.code} msg=${prepData.msg || "\u672A\u77E5"} (${filePath})`);
          }
          const uploadId = prepData.data?.upload_id;
          if (!uploadId) {
            throw new Error(`\u5206\u7247\u4E0A\u4F20 prepare \u8FD4\u56DE\u7A7A upload_id (${filePath})`);
          }
          const fd = fs.openSync(filePath, "r");
          try {
            for (let seq = 0; seq < blockNum; seq++) {
              const offset = seq * BLOCK_SIZE;
              const length = Math.min(BLOCK_SIZE, fileSize - offset);
              const buf = Buffer.alloc(length);
              fs.readSync(fd, buf, 0, length, offset);
              let a = 1, b = 0;
              const MOD = 65521;
              for (let i = 0; i < buf.length; i++) {
                a = (a + buf[i]) % MOD;
                b = (b + a) % MOD;
              }
              const checksum = String((b << 16 | a) >>> 0);
              const form = new FormData2();
              form.append("upload_id", uploadId);
              form.append("seq", seq);
              form.append("size", length);
              form.append("checksum", checksum);
              form.append("file", buf, { filename: `part_${seq}`, contentType: "application/octet-stream" });
              const partResp = await this.requestWithRetry(
                (token) => axios.post(
                  "https://open.feishu.cn/open-apis/drive/v1/medias/upload_part",
                  form,
                  { headers: { Authorization: `Bearer ${token}`, ...form.getHeaders() } }
                )
              );
              const partData = partResp.data || {};
              if (partData.code && partData.code !== 0) {
                throw new Error(`\u5206\u7247\u4E0A\u4F20 part ${seq}/${blockNum} \u5931\u8D25: code=${partData.code} msg=${partData.msg || "\u672A\u77E5"} (${filePath})`);
              }
            }
          } finally {
            fs.closeSync(fd);
          }
          const finResp = await this.requestWithRetry(
            (token) => axios.post(
              "https://open.feishu.cn/open-apis/drive/v1/medias/upload_finish",
              { upload_id: uploadId, block_num: blockNum },
              { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
            )
          );
          const finData = finResp.data || {};
          if (finData.code && finData.code !== 0) {
            throw new Error(`\u5206\u7247\u4E0A\u4F20 finish \u5931\u8D25: code=${finData.code} msg=${finData.msg || "\u672A\u77E5"} (${filePath})`);
          }
          const fileToken = finData.data?.file_token;
          if (!fileToken) {
            throw new Error(`\u5206\u7247\u4E0A\u4F20 finish \u8FD4\u56DE\u7A7A fileToken (${filePath}): ${JSON.stringify(finData).slice(0, 200)}`);
          }
          return { originalName, fileToken };
        };
        try {
          return await mapWithConcurrency(list, concurrency, async (imagePath) => {
            const originalName = path.basename(imagePath);
            const cachedToken = tryRecover(imagePath);
            if (cachedToken) {
              doneCount += 1;
              if (onProgress) {
                try {
                  onProgress(
                    doneCount,
                    total,
                    originalName,
                    true
                    /* fromCache */
                  );
                } catch (_) {
                }
              }
              return { originalName, fileToken: cachedToken };
            }
            const result = await uploadOne(imagePath);
            recordRecovery(imagePath, result.fileToken);
            doneCount += 1;
            if (onProgress) {
              try {
                onProgress(doneCount, total, result.originalName, false);
              } catch (_) {
              }
            }
            return result;
          });
        } finally {
          if (recoveryDirty) {
            try {
              persistRecovery();
            } catch (_) {
            }
          }
        }
      }
      // 整批导入完成后,清掉本批用过的 recovery 条目,避免长期堆积。
      // 调用时机:server.js 在 create-records 全部 records 处理完后调用。
      // TODO(B4 冷眼审查 P0-1): 同图被两条记录引用时会误删失败记录的 cache,
      // 需要 Map<imagePath, Set<noteKey>> 反向索引,只清"全部 noteKey 都成功"的图
      //
      // 调用方(server.js)只传 imagePaths,拿不到 platform/appToken,而 makeRecoveryKey
      // 现在带 scope 前缀(`${scope}|${imagePath}|${size}|${mtime}`)。这里按"后缀匹配"清理:
      // 对每个 imagePath 算出不含 scope 的后缀 `|${imagePath}|${size}|${mtime}`,遍历 cache
      // 所有 key,凡是以该后缀结尾的一并删掉——这样同一张图在双表模式下留下的多个 scope
      // 缓存条目会被一起清干净,不需要改调用方签名。
      clearImportRecoveryFor(imagePaths) {
        if (!Array.isArray(imagePaths) || imagePaths.length === 0) return;
        const cache = getRecovery();
        let dirty = false;
        for (const p of imagePaths) {
          let suffix;
          try {
            const stat = fs.statSync(p);
            suffix = `|${p}|${stat.size}|${Math.floor(stat.mtimeMs)}`;
          } catch (_) {
            suffix = `|${p}`;
          }
          for (const key of Object.keys(cache)) {
            if (key.endsWith(suffix)) {
              delete cache[key];
              dirty = true;
            }
          }
        }
        if (dirty) {
          try {
            persistRecovery();
          } catch (_) {
          }
        }
      }
      async findRecordByFingerprint(fingerprint, platform) {
        const { appToken, tableId } = this._resolveTable(platform);
        try {
          const resp = await this.requestWithRetry(
            (token) => axios.post(
              `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`,
              {
                filter: {
                  conjunction: "and",
                  conditions: [
                    { field_name: "\u5BFC\u5165\u6307\u7EB9", operator: "contains", value: [fingerprint] }
                  ]
                },
                page_size: 1
              },
              { headers: { Authorization: `Bearer ${token}` } }
            )
          );
          const items = resp.data.data?.items || [];
          return items[0]?.record_id || null;
        } catch (_) {
          return null;
        }
      }
    };
    module2.exports = FeishuClient;
    module2.exports.makeRecoveryKey = makeRecoveryKey;
    module2.exports.parseAttachmentSortKey = parseAttachmentSortKey;
    module2.exports.orderAttachmentsForDownload = orderAttachmentsForDownload;
    module2.exports.normalizePlatformKey = normalizePlatformKey;
    module2.exports.filterFieldsForPlatform = filterFieldsForPlatform;
    module2.exports.COMMON_FEISHU_FIELDS = COMMON_FEISHU_FIELDS;
    module2.exports.PLATFORM_ONLY_FEISHU_FIELDS = PLATFORM_ONLY_FEISHU_FIELDS;
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/publisher.js
var require_publisher = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/publisher.js"(exports2, module2) {
    var path = require("path");
    var fs = require("fs");
    var crypto = require("crypto");
    var axios = require_axios();
    var { loadConfig, readLedger, saveLedger, readHistory, saveHistory, getHistoryPath, getRuntimePaths } = require_zhifa_integration_config();
    var { mapWithConcurrency } = require_async_utils();
    var {
      normalizePublishedEntry,
      createSubmittedEntry,
      markEntryObservedPublished
    } = require_publish_guard();
    var DEFAULT_API_BASE_URL = "https://www.yixiaoer.cn/api";
    var DEFAULT_PENDING_STATUS_GUARD_MS = 2 * 60 * 1e3;
    var C1_DEDUP_WINDOW_HOURS = 12;
    var SUBMISSION_GRANT = /* @__PURE__ */ Symbol("persistent-publish-permit");
    var inFlightAccountLocks = /* @__PURE__ */ new Map();
    var PLATFORM_RULES = {
      DouYin: { code: "DouYin", name: "\u6296\u97F3", supportedTypes: ["video", "imageText", "article"] },
      XiaoHongShu: { code: "XiaoHongShu", name: "\u5C0F\u7EA2\u4E66", supportedTypes: ["video", "imageText"] }
    };
    function getProjectConfig() {
      return loadConfig();
    }
    function normalizeAccountAlias(value) {
      return String(value || "").trim();
    }
    function collectAccountAliases(account = {}) {
      const candidates = [
        account.platformAccountName,
        account.accountName,
        account.name,
        account.nick,
        account.nickname,
        account.nickName,
        account.userName,
        account.displayName,
        account.remark,
        account.remarkName,
        account.memo,
        account.platformAccountNickname,
        account.platformAccountRemark,
        account.platformAccountAlias,
        account.alias
      ];
      const aliases = [];
      const seen = /* @__PURE__ */ new Set();
      for (const item of candidates) {
        const text = normalizeAccountAlias(item);
        if (!text) continue;
        const key = text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        aliases.push(text);
      }
      return aliases;
    }
    var loginDone = false;
    var authSignature = null;
    var activeYixiaoerConfig = null;
    var cachedHttpClient = null;
    var cachedHttpClientSignature = null;
    var cachedValidAccountIds = null;
    var cachedValidAccountIdsSignature = null;
    var cachedValidAccountIdsAt = 0;
    var ACCOUNT_VALIDATION_CACHE_TTL_MS = 60 * 1e3;
    function resetRuntimeState() {
      loginDone = false;
      authSignature = null;
      activeYixiaoerConfig = null;
      cachedHttpClient = null;
      cachedHttpClientSignature = null;
      cachedValidAccountIds = null;
      cachedValidAccountIdsSignature = null;
      cachedValidAccountIdsAt = 0;
    }
    function getYixiaoerConfig(config) {
      return config?.yixiaoer || config || {};
    }
    function getApiSignature(config) {
      const yixiaoerConfig = getYixiaoerConfig(config);
      return [
        yixiaoerConfig.baseUrl || DEFAULT_API_BASE_URL,
        yixiaoerConfig.apiKey || "",
        yixiaoerConfig.teamId || "",
        yixiaoerConfig.clientId || ""
      ].join(":");
    }
    function getActiveYixiaoerConfig() {
      if (activeYixiaoerConfig) return activeYixiaoerConfig;
      return getProjectConfig().yixiaoer || {};
    }
    function createHttpClient(config) {
      const yixiaoerConfig = getYixiaoerConfig(config);
      const signature = getApiSignature(yixiaoerConfig);
      if (cachedHttpClient && cachedHttpClientSignature === signature) {
        return cachedHttpClient;
      }
      const client = axios.create({
        baseURL: yixiaoerConfig.baseUrl || DEFAULT_API_BASE_URL,
        // 链路 C1 防御：30s → 90s。慢网络/Mac 唤醒后的网络栈恢复需要更长容错。
        timeout: 9e4,
        headers: {
          "Content-Type": "application/json",
          "x-client": "openclaw",
          Authorization: yixiaoerConfig.apiKey
        }
      });
      cachedHttpClient = client;
      cachedHttpClientSignature = signature;
      return client;
    }
    function isTransientNetworkError(error) {
      if (error.response) return false;
      const msg = String(error.message || "");
      const code = String(error.code || "");
      return /socket hang up|EPIPE|write EPIPE|ECONNRESET|ETIMEDOUT|ECONNABORTED/i.test(msg + " " + code);
    }
    async function requestApi(config, method, endpoint, data, { noRetry = false } = {}) {
      const client = createHttpClient(config);
      const doRequest = () => client.request({
        method,
        url: endpoint,
        params: method === "GET" ? data : void 0,
        data: method === "GET" ? void 0 : data
      });
      let response;
      try {
        response = await doRequest();
      } catch (error) {
        if (!noRetry && isTransientNetworkError(error)) {
          console.warn(`\u26A0\uFE0F ${method} ${endpoint} \u7F51\u7EDC\u6296\u52A8 (${error.message})\uFF0C2 \u79D2\u540E\u91CD\u8BD5...`);
          await new Promise((r) => setTimeout(r, 2e3));
          try {
            response = await doRequest();
          } catch (retryError) {
            const message = retryError.response?.data?.message || retryError.message;
            const err = new Error(`\u8681\u5C0F\u4E8CAPI\u9519\u8BEF: ${message}`);
            err.response = retryError.response;
            throw err;
          }
        } else {
          const message = error.response?.data?.message || error.message;
          const err = new Error(`\u8681\u5C0F\u4E8CAPI\u9519\u8BEF: ${message}`);
          err.response = error.response;
          throw err;
        }
      }
      return response.data?.data !== void 0 ? response.data.data : response.data;
    }
    async function requestApiWithFallback(config, method, primaryPath, fallbackPath, params) {
      try {
        return await requestApi(config, method, primaryPath, params);
      } catch (e) {
        if (e?.response?.status === 404) {
          console.warn(`\u26A0\uFE0F ${primaryPath} \u8FD4\u56DE 404\uFF0C\u964D\u7EA7\u5230 ${fallbackPath}`);
          return await requestApi(config, method, fallbackPath, params);
        }
        throw e;
      }
    }
    async function getTeams(config) {
      const result = await requestApi(config, "GET", "/teams");
      return result?.data || result || [];
    }
    async function getAccounts(config, params = {}) {
      const result = await requestApiWithFallback(config, "GET", "/v2/platform/accounts", "/platform-accounts", {
        page: 1,
        size: 200,
        ...params
      });
      return {
        data: result?.data || [],
        totalSize: result?.totalSize || 0,
        page: result?.page || params.page || 1,
        size: result?.size || params.size || 200
      };
    }
    async function getAllAccounts(config, params = {}) {
      const pageSize = Math.min(Number(params.size) || 200, 200);
      let page = Number(params.page) || 1;
      const items = [];
      while (true) {
        const result = await getAccounts(config, {
          ...params,
          page,
          size: pageSize
        });
        const currentItems = result.data || [];
        items.push(...currentItems);
        if (currentItems.length < pageSize) break;
        if (result.totalSize && items.length >= result.totalSize) break;
        page += 1;
      }
      return items;
    }
    async function getPublishRecordsApi(config, params = {}) {
      const result = await requestApiWithFallback(config, "GET", "/v2/taskSets", "/taskSets", {
        page: params.page || 1,
        size: params.size || 20
      });
      return {
        data: Array.isArray(result?.data) ? result.data : (() => {
          throw new Error("\u8681\u5C0F\u4E8C\u4EFB\u52A1\u5217\u8868\u7ED3\u6784\u65E0\u6548");
        })(),
        totalSize: result?.totalSize ?? null,
        page: result?.page || params.page || 1,
        size: result?.size || params.size || 20
      };
    }
    async function getUploadUrlApi(config, fileName, fileSize, contentType) {
      const result = await requestApi(config, "GET", "/storages/cloud-publish/upload-url", {
        fileName,
        fileSize,
        contentType
      });
      return {
        uploadUrl: result?.serviceUrl || result?.uploadUrl || result?.data?.serviceUrl,
        fileKey: result?.key || result?.fileKey || result?.data?.key
      };
    }
    async function getAccountMusicApi(config, params) {
      const { platformAccountId, ...query } = params;
      return requestApi(config, "GET", `/platform-accounts/${platformAccountId}/music`, query);
    }
    async function getAccountMusicCategoryApi(config, platformAccountId) {
      return requestApi(config, "GET", `/platform-accounts/${platformAccountId}/music/category`);
    }
    async function publishTaskApi(config, payload) {
      return requestApi(config, "POST", "/taskSets/v2", payload, { noRetry: true });
    }
    function normalizePlatform(input) {
      if (PLATFORM_RULES[input]) return input;
      const found = Object.values(PLATFORM_RULES).find((item) => item.name === input);
      return found ? found.code : null;
    }
    function normalizePublishType(input) {
      if (input === "image") return "imageText";
      if (input === "video" || input === "article" || input === "imageText") return input;
      return null;
    }
    function escapeHtml(text) {
      return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    function escapeHtmlAttr(text) {
      return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    }
    function buildRichTopicDescription(description, tags = []) {
      const paragraphs = String(description || "").split(/\r?\n+/).map((line) => line.trim()).filter(Boolean).map((line) => `<p>${escapeHtml(line)}</p>`);
      const topicTags = normalizeTags(tags);
      if (topicTags.length > 0) {
        const topicHtml = topicTags.map((tag) => `<topic text="${escapeHtmlAttr(tag)}">#${escapeHtml(tag)}</topic>`).join("");
        paragraphs.push(`<p>${topicHtml}</p>`);
      }
      return paragraphs.join("") || "<p></p>";
    }
    function buildContentPublishForm(platformName, publishType, params) {
      const form = {
        formType: "task"
      };
      if (publishType === "video" || publishType === "article") {
        form.covers = [];
      }
      const normalizedDescription = params.normalizedDescription !== void 0 ? params.normalizedDescription : params.description || "";
      if (publishType === "video") {
        form.title = params.title || "";
        if (normalizedDescription) form.description = normalizedDescription;
        form.declaration = 0;
        form.tagType = "\u4F4D\u7F6E";
        form.visibleType = 0;
        form.allow_save = 1;
      } else if (publishType === "imageText") {
        form.title = params.title || "";
        if (normalizedDescription) form.description = normalizedDescription;
        form.declaration = 0;
        form.visibleType = 0;
      } else if (publishType === "article") {
        form.title = params.title || "";
        if (normalizedDescription) form.description = normalizedDescription;
        form.visibleType = 0;
        form.verticalCovers = [];
        if (typeof params.createType === "number") form.createType = params.createType;
        if (typeof params.pubType === "number") form.pubType = params.pubType;
      }
      if (params.tags?.length && platformName !== "\u5C0F\u7EA2\u4E66" && platformName !== "\u6296\u97F3") {
        form.tags = params.tags;
      }
      if (params.music) {
        form.music = params.music;
      }
      return form;
    }
    async function uploadFileToOss(config, filePath) {
      const baseName = path.basename(filePath);
      const fileSize = fs.statSync(filePath).size;
      const ext = path.extname(baseName);
      const nameOnly = baseName.slice(0, baseName.length - ext.length);
      const ns = crypto.randomBytes(6).toString("hex");
      const fileName = `${ns}_${nameOnly}${ext}`;
      let contentType = "application/octet-stream";
      if (fileName.endsWith(".mp4")) contentType = "video/mp4";
      else if (/\.(jpg|jpeg)$/i.test(fileName)) contentType = "image/jpeg";
      else if (/\.png$/i.test(fileName)) contentType = "image/png";
      else if (/\.gif$/i.test(fileName)) contentType = "image/gif";
      const uploadResult = await getUploadUrlApi(config, fileName, fileSize, contentType);
      if (!uploadResult.uploadUrl || !uploadResult.fileKey) {
        throw new Error("\u83B7\u53D6\u8D44\u6E90\u76F4\u4F20\u5730\u5740\u5931\u8D25");
      }
      const fileStream = fs.createReadStream(filePath);
      fileStream.on("error", () => {
      });
      await axios.put(uploadResult.uploadUrl, fileStream, {
        headers: {
          "Content-Type": contentType,
          "Content-Length": fileSize
        },
        maxContentLength: Infinity,
        maxBodyLength: Infinity
      });
      return { key: uploadResult.fileKey, size: fileSize };
    }
    async function ensureLogin(config) {
      const yixiaoerConfig = getYixiaoerConfig(config);
      if (!yixiaoerConfig.apiKey) {
        throw new Error("\u672A\u914D\u7F6E\u8681\u5C0F\u4E8C\u5B98\u65B9 API Key");
      }
      const nextSignature = getApiSignature(yixiaoerConfig);
      if (loginDone && authSignature === nextSignature) return;
      const teams = await getTeams(yixiaoerConfig);
      const team = teams.find((t) => t.id === yixiaoerConfig.teamId);
      if (!team) throw new Error("\u672A\u627E\u5230\u6307\u5B9A\u56E2\u961F");
      loginDone = true;
      authSignature = nextSignature;
      activeYixiaoerConfig = yixiaoerConfig;
      console.log(`\u2705 \u8681\u5C0F\u4E8C\u8FDE\u63A5\u6210\u529F (\u56E2\u961F: ${team.name} / \u5B98\u65B9\u5F00\u653EAPI)`);
    }
    async function getAccountList(options = {}) {
      const yixiaoerConfig = getActiveYixiaoerConfig();
      const params = { page: 1, size: 200 };
      if (options.loginStatus !== void 0) {
        params.loginStatus = options.loginStatus;
      }
      return getAllAccounts(yixiaoerConfig, params);
    }
    async function getAccountAliasIndex(options = {}) {
      const accounts = await getAccountList(options);
      const index = /* @__PURE__ */ new Map();
      for (const account of accounts) {
        const aliases = collectAccountAliases(account);
        for (const alias of aliases) {
          index.set(alias.toLowerCase(), {
            id: account.id,
            account,
            aliases
          });
        }
      }
      return index;
    }
    async function validateAccount(platformAccountId) {
      const nextSignature = getApiSignature(getActiveYixiaoerConfig());
      const now = Date.now();
      if (!cachedValidAccountIds || cachedValidAccountIdsSignature !== nextSignature || now - cachedValidAccountIdsAt > ACCOUNT_VALIDATION_CACHE_TTL_MS) {
        const accounts = await getAccountList({ loginStatus: 1 });
        cachedValidAccountIds = new Set(accounts.map((account) => account.id).filter(Boolean));
        cachedValidAccountIdsSignature = nextSignature;
        cachedValidAccountIdsAt = now;
      }
      return cachedValidAccountIds.has(platformAccountId);
    }
    async function getPublishRecords(options = {}) {
      const yixiaoerConfig = getActiveYixiaoerConfig();
      const result = await getPublishRecordsApi(yixiaoerConfig, {
        page: options.page || 1,
        size: options.size || 50
      });
      return result.data || [];
    }
    async function getAllPublishTasks(yixiaoerConfig) {
      const tasks = [];
      const seenIds = new Set();
      let expectedTotal = null;
      for (let page = 1; ; page++) {
        const result = await getPublishRecordsApi(yixiaoerConfig, { page, size: 200 });
        if (!Array.isArray(result.data)) throw new Error("蚁小二任务分页返回格式无效");
        if (result.totalSize !== null && result.totalSize !== undefined) {
          const total = Number(result.totalSize);
          if (!Number.isSafeInteger(total) || total < 0 || expectedTotal !== null && total !== expectedTotal) throw new Error("蚁小二任务总数无效或查询期间发生变化，本轮不提交");
          expectedTotal = total;
        }
        for (const item of result.data) {
          const id = String(item.id || item.taskSetId || "");
          if (!id || seenIds.has(id)) throw new Error("蚁小二任务分页重复或编号缺失，未能完整读取，本轮不提交");
          seenIds.add(id);
        }
        tasks.push(...result.data);
        if (expectedTotal !== null && tasks.length > expectedTotal) throw new Error("蚁小二任务数量超过返回总数，本轮不提交");
        if (result.data.length < 200) {
          if (expectedTotal !== null && tasks.length !== expectedTotal) throw new Error("蚁小二任务分页提前结束，未能完整读取，本轮不提交");
          return tasks;
        }
        if (expectedTotal !== null && tasks.length === expectedTotal) return tasks;
      }
    }
    async function getTaskSetStatus(taskSetId) {
      if (!taskSetId) throw new Error("\u7F3A\u5C11\u672C\u8F6E\u7ED3\u6784\u5316\u4EFB\u52A1ID");
      const records = await getAllPublishTasks(getActiveYixiaoerConfig());
      const task = records.find((r) => String(r.id || "") === String(taskSetId) || String(r.taskSetId || "") === String(taskSetId));
      return task?.taskSetStatus || null;
    }
    function classifyTaskStatus(status) {
      if (status === "allsuccessful") return "published";
      if (status === "allfailed") return "failed_confirmed";
      if (status === "pending" || status === "publishing") return "accepted";
      return "unknown";
    }
    function extractTaskMeta(responseData) {
      if (typeof responseData === "string") {
        const taskId = responseData.trim();
        return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId) ? { taskId, raw: responseData } : {};
      }
      if (!responseData || typeof responseData !== "object") return {};
      const candidates = [
        responseData.taskSetId,
        responseData.taskId,
        responseData.id,
        responseData.data?.taskSetId,
        responseData.data?.taskId,
        responseData.data?.id
      ].filter(Boolean);
      return {
        taskId: candidates[0] || null,
        raw: responseData
      };
    }
    async function searchMusic(platformAccountId, keyword) {
      return browseMusic(platformAccountId, { keyword });
    }
    async function browseMusic(platformAccountId, options = {}) {
      const yixiaoerConfig = getActiveYixiaoerConfig();
      const categoryId = options.categoryId || "";
      const categoryName = options.categoryName || "";
      if (typeof categoryId !== "string" || typeof categoryName !== "string" || Boolean(categoryId.trim()) !== Boolean(categoryName.trim())) {
        throw new Error("\u97F3\u4E50\u699C\u5355\u7684\u5206\u7C7B ID \u4E0E\u540D\u79F0\u987B\u6210\u5BF9\u63D0\u4F9B");
      }
      const result = await getAccountMusicApi(yixiaoerConfig, {
        platformAccountId,
        nextPage: options.nextPage,
        ...categoryId.trim() ? { categoryId, categoryName } : { keyWord: options.keyword || "" }
      });
      const data = result?.data ?? result;
      const list = Array.isArray(data) ? data : data?.dataList;
      if (!Array.isArray(list) || list.some((item) => !item || typeof item !== "object" || Array.isArray(item) || typeof item.yixiaoerId !== "string" || !item.yixiaoerId.trim() || typeof item.yixiaoerName !== "string" || !item.yixiaoerName.trim())) {
        throw new Error("\u97F3\u4E50\u5217\u8868\u8FD4\u56DE\u683C\u5F0F\u5F02\u5E38\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5");
      }
      return {
        list,
        nextPage: data.nextPage || null
      };
    }
    async function searchMusicGeneral(keyword) {
      const accounts = await getAccountList();
      const douyinAccount = accounts.find((a) => a.platformType === 0 || a.platformName === "\u6296\u97F3");
      if (!douyinAccount) {
        throw new Error("\u672A\u627E\u5230\u53EF\u7528\u7684\u6296\u97F3\u8D26\u53F7\u6765\u641C\u7D22\u97F3\u4E50");
      }
      return await searchMusic(douyinAccount.id, keyword);
    }
    async function autoSearchMusic(platformAccountId, keyword, exactName = null) {
      if (!keyword && !exactName) return null;
      try {
        const searchTerm = exactName || keyword;
        const isExact = !!exactName;
        console.log(`  \u{1F3B5} \u641C\u7D22\u914D\u4E50: "${searchTerm}" ${isExact ? "(\u7CBE\u786E\u5339\u914D)" : "(\u5173\u952E\u8BCD\u5339\u914D)"}`);
        const { list: musicList } = await browseMusic(platformAccountId, { keyword: searchTerm });
        if (musicList.length === 0) return null;
        let selectedMusic = musicList[0];
        if (isExact) {
          const exactMatch = musicList.find(
            (music) => music.yixiaoerName === exactName || music.yixiaoerName.includes(exactName) || exactName.includes(music.yixiaoerName)
          );
          if (exactMatch) {
            selectedMusic = exactMatch;
            console.log(`  \u2705 \u7CBE\u786E\u5339\u914D\u6210\u529F: ${selectedMusic.yixiaoerName}`);
          } else {
            console.log(`  \u26A0\uFE0F \u7CBE\u786E\u5339\u914D\u5931\u8D25\uFF0C\u4F7F\u7528\u7B2C\u4E00\u9996: ${selectedMusic.yixiaoerName}`);
          }
        }
        return {
          id: selectedMusic.yixiaoerId,
          text: selectedMusic.yixiaoerName,
          raw: selectedMusic.raw
        };
      } catch (e) {
        console.log(`  \u26A0\uFE0F \u97F3\u4E50\u641C\u7D22\u5931\u8D25: ${e.message}`);
        return null;
      }
    }
    async function getMusicCategories(platformAccountId) {
      const yixiaoerConfig = getActiveYixiaoerConfig();
      const result = await getAccountMusicCategoryApi(yixiaoerConfig, platformAccountId);
      const data = result?.data ?? result;
      const categories = Array.isArray(data) ? data : data?.dataList;
      if (!Array.isArray(categories) || categories.some((item) => !item || typeof item !== "object" || Array.isArray(item) || typeof item.yixiaoerId !== "string" || !item.yixiaoerId.trim() || typeof item.yixiaoerName !== "string" || !item.yixiaoerName.trim())) {
        throw new Error("\u97F3\u4E50\u5206\u7C7B\u8FD4\u56DE\u683C\u5F0F\u5F02\u5E38\uFF0C\u672A\u53D6\u5F97\u53EF\u7528\u70ED\u95E8\u699C");
      }
      return categories;
    }
    async function publishContent(params) {
      if (params?._permitGate?.grant !== SUBMISSION_GRANT) throw new Error("\u7F3A\u5C11\u6301\u4E45\u53D1\u5E03\u8BB8\u53EF\uFF0C\u76F4\u63A5\u63D0\u4EA4\u5165\u53E3\u5DF2\u62D2\u7EDD");
      const yixiaoerConfig = {
        ...getActiveYixiaoerConfig(),
        ...getYixiaoerConfig(params),
        teamId: params.teamId || getActiveYixiaoerConfig().teamId
      };
      const publishType = normalizePublishType(params.publishType || "imageText");
      if (!publishType) {
        return { success: false, message: "\u4E0D\u652F\u6301\u7684\u53D1\u5E03\u7C7B\u578B" };
      }
      const platformCodes = [];
      const platformForms = {};
      let primaryPlatformName = "";
      for (const platformInput of params.platforms || []) {
        const platformCode = normalizePlatform(platformInput);
        if (!platformCode) {
          return { success: false, message: `\u4E0D\u652F\u6301\u7684\u5E73\u53F0: ${platformInput}` };
        }
        if (!PLATFORM_RULES[platformCode].supportedTypes.includes(publishType)) {
          return { success: false, message: `${platformInput}\u4E0D\u652F\u6301${publishType}` };
        }
        platformCodes.push(platformCode);
        primaryPlatformName = primaryPlatformName || PLATFORM_RULES[platformCode].name;
        platformForms[PLATFORM_RULES[platformCode].name] = { formType: "task" };
      }
      const normalizedDescription = primaryPlatformName === "\u5C0F\u7EA2\u4E66" || primaryPlatformName === "\u6296\u97F3" ? buildRichTopicDescription(params.description || "", params.tags || []) : params.description || "";
      const contentPublishForm = buildContentPublishForm(primaryPlatformName, publishType, {
        title: params.title,
        description: params.description || "",
        normalizedDescription,
        createType: params.createType,
        pubType: params.pubType,
        tags: params.tags,
        music: params.music
      });
      const accountForm = {
        platformAccountId: params.platformAccountId,
        publishContentId: params.publishContentId,
        coverKey: params.coverKey,
        contentPublishForm,
        mediaId: ""
      };
      if (publishType === "video" && params.videoPath) {
        if (params.videoPath.startsWith("http")) {
          accountForm.video = {
            path: params.videoPath,
            duration: params.videoDuration || 0,
            width: params.videoWidth || 1080,
            height: params.videoHeight || 1920,
            size: params.videoSize || 0
          };
        } else {
          const videoInfo = await uploadFileToOss(yixiaoerConfig, params.videoPath);
          accountForm.video = {
            key: videoInfo.key,
            duration: params.videoDuration || 0,
            width: params.videoWidth || 1080,
            height: params.videoHeight || 1920,
            size: videoInfo.size
          };
        }
      }
      if (params.coverPath) {
        if (params.coverPath.startsWith("http")) {
          accountForm.cover = {
            path: params.coverPath,
            width: params.coverWidth || 1080,
            height: params.coverHeight || 1920,
            size: params.coverSize || 0
          };
        } else {
          const coverInfo = await uploadFileToOss(yixiaoerConfig, params.coverPath);
          accountForm.coverKey = coverInfo.key;
          accountForm.cover = {
            key: coverInfo.key,
            width: params.coverWidth || 1080,
            height: params.coverHeight || 1920,
            size: coverInfo.size
          };
        }
      }
      if (publishType === "imageText" && params.imagePaths?.length) {
        const ALLOWED_FORMATS = /* @__PURE__ */ new Set(["jpg", "png", "gif"]);
        const inferFormat = (p) => {
          const ext = path.extname(p || "").slice(1).toLowerCase();
          if (!ext) return "jpg";
          if (ext === "jpeg") return "jpg";
          if (ALLOWED_FORMATS.has(ext)) return ext;
          return "jpg";
        };
        const uploadConcurrency = Math.max(1, Number(params.rules?.uploadConcurrency) || 3);
        const imageObjects = await mapWithConcurrency(params.imagePaths, uploadConcurrency, async (imagePath) => {
          if (imagePath.startsWith("http")) {
            return {
              path: imagePath,
              width: params.coverWidth || 1080,
              height: params.coverHeight || 1920,
              size: params.coverSize || 0,
              format: inferFormat(imagePath)
            };
          }
          const imageInfo = await uploadFileToOss(yixiaoerConfig, imagePath);
          return {
            key: imageInfo.key,
            width: params.coverWidth || 1080,
            height: params.coverHeight || 1920,
            size: imageInfo.size,
            format: inferFormat(imagePath)
          };
        });
        accountForm.images = imageObjects;
        contentPublishForm.images = imageObjects;
        if (!accountForm.coverKey && imageObjects.length > 0) {
          const first = imageObjects[0];
          if (first.key) accountForm.coverKey = first.key;
          accountForm.cover = {
            key: first.key,
            path: first.path,
            width: first.width,
            height: first.height,
            size: first.size,
            ...first.format ? { format: first.format } : {}
          };
        }
      }
      const platformNames = platformCodes.map((code) => PLATFORM_RULES[code].name);
      const finalPublishChannel = params.clientId ? "local" : params.publishChannel || "cloud";
      const payload = {
        clientId: finalPublishChannel === "cloud" ? null : params.clientId || null,
        platforms: platformNames,
        publishType,
        publishChannel: finalPublishChannel,
        coverKey: accountForm.coverKey || "",
        proxyId: params.proxyId,
        publishArgs: {
          accountForms: [accountForm],
          platformForms,
          content: normalizedDescription || void 0
        }
      };
      const DEBUG_LOG_MAX_BYTES = 10 * 1024 * 1024;
      const debugLogFile = (() => {
        try {
          const paths = getRuntimePaths();
          if (!fs.existsSync(paths.logsDir)) fs.mkdirSync(paths.logsDir, { recursive: true });
          return path.join(paths.logsDir, "publisher-debug.log");
        } catch (e) {
          return null;
        }
      })();
      const writeDebugLog = (label, obj) => {
        if (!debugLogFile) return;
        try {
          if (fs.existsSync(debugLogFile)) {
            const stat = fs.statSync(debugLogFile);
            if (stat.size > DEBUG_LOG_MAX_BYTES) {
              fs.writeFileSync(debugLogFile, `===== [${(/* @__PURE__ */ new Date()).toISOString()}] \u65E5\u5FD7\u8D85\u8FC7 ${Math.round(DEBUG_LOG_MAX_BYTES / 1024 / 1024)}MB,\u5DF2\u81EA\u52A8\u6E05\u7A7A =====
`, "utf-8");
            }
          }
          const line = `
===== [${(/* @__PURE__ */ new Date()).toISOString()}] ${label} =====
${typeof obj === "string" ? obj : JSON.stringify(obj, null, 2)}
`;
          fs.appendFileSync(debugLogFile, line, "utf-8");
        } catch (_) {
        }
      };
      writeDebugLog("\u8681\u5C0F\u4E8C\u8BF7\u6C42 payload \u8BCA\u65AD (shape)", {
        publishType,
        publishChannel: finalPublishChannel,
        platforms: platformNames,
        coverKey: payload.coverKey,
        accountFormShape: {
          hasOuterImages: Array.isArray(accountForm.images),
          outerImageCount: accountForm.images?.length || 0,
          cpfHasImages: Array.isArray(contentPublishForm.images),
          cpfImageCount: contentPublishForm.images?.length || 0,
          hasCover: !!accountForm.cover,
          contentPublishFormKeys: Object.keys(contentPublishForm),
          firstImageSample: accountForm.images?.[0] || null,
          coverSample: accountForm.cover || null
        },
        rawAccountFormKeys: Object.keys(accountForm),
        rawPayloadKeys: Object.keys(payload)
      });
      writeDebugLog("\u5B8C\u6574 contentPublishForm", contentPublishForm);
      writeDebugLog("\u5B8C\u6574 accountForm (\u542B\u5168\u90E8 images)", accountForm);
      writeDebugLog("\u5B8C\u6574 payload (\u53D1\u5F80 /taskSets/v2)", payload);
      let data;
      try {
        await params._permitGate.beforeSubmit();
        data = await publishTaskApi(yixiaoerConfig, payload);
        await params._permitGate.accepted(data);
        writeDebugLog("\u8681\u5C0F\u4E8C API \u6210\u529F\u54CD\u5E94", data);
      } catch (apiErr) {
        writeDebugLog("\u8681\u5C0F\u4E8C API \u5931\u8D25\u54CD\u5E94", {
          message: apiErr?.message,
          stack: apiErr?.stack,
          response: apiErr?.response?.data,
          status: apiErr?.response?.status
        });
        throw apiErr;
      }
      const finalized = false;
      return {
        success: true,
        finalized,
        message: `\u2705 ${finalPublishChannel === "local" ? "\u672C\u673A\u53D1\u5E03" : "\u4E91\u53D1\u5E03"}\u4EFB\u52A1\u5DF2\u63D0\u4EA4\u5230 ${platformNames.join(", ")}`,
        data
      };
    }
    var publishedCache = /* @__PURE__ */ new Map();
    var publishHistoryCache = /* @__PURE__ */ new Map();
    function loadPublishedLedger() {
      try {
        const data = readLedger();
        for (const key of Object.keys(data || {})) {
          const entry = normalizePublishedEntry(data[key]);
          if (entry) publishedCache.set(key, entry);
        }
      } catch (e) {
        const msg = `\u{1F6A8} \u8BFB\u53D6\u53D1\u5E03\u8D26\u672C\u5931\u8D25: ${e.message}\u3002\u9632\u91CD\u8D26\u672C\u4E0D\u53EF\u7528\uFF0C\u62D2\u7EDD\u542F\u52A8\u3002`;
        console.error(msg);
        throw new Error(msg);
      }
    }
    function savePublishedLedger() {
      try {
        const data = Object.fromEntries(publishedCache.entries());
        saveLedger(data);
      } catch (e) {
        throw new Error(`\u4FDD\u5B58\u53D1\u5E03\u8D26\u672C\u5931\u8D25: ${e.message}`);
      }
    }
    function loadPublishHistory() {
      try {
        const data = readHistory();
        for (const recordId of Object.keys(data || {})) {
          publishHistoryCache.set(recordId, data[recordId] || {});
        }
      } catch (e) {
        const msg = `\u{1F6A8} \u8BFB\u53D6\u8840\u7EDF\u8D26\u672C\u5931\u8D25: ${e.message}\u3002\u8DE8\u8D26\u53F7\u9632\u62A4\u4E0D\u53EF\u7528\uFF0C\u62D2\u7EDD\u542F\u52A8\u3002`;
        console.error(msg);
        throw new Error(msg);
      }
    }
    function findCrossRecordByContentHash(currentRecordId, platform, contentHash) {
      if (!contentHash) return null;
      for (const [otherRecordId, entry] of publishHistoryCache.entries()) {
        if (otherRecordId === currentRecordId) continue;
        const list = Array.isArray(entry?.[platform]) ? entry[platform] : [];
        const match = list.find((item) => item?.contentHash === contentHash);
        if (match) {
          return {
            recordId: otherRecordId,
            accountName: match.accountName || "",
            accountId: match.accountId || null,
            at: match.at || null
          };
        }
      }
      return null;
    }
    function savePublishHistory() {
      const data = Object.fromEntries(publishHistoryCache.entries());
      saveHistory(data);
    }
    function getPublishKey(recordId, platform) {
      return `${recordId}:${platform}`;
    }
    function isAlreadyPublished(recordId, platform) {
      return publishedCache.has(getPublishKey(recordId, platform));
    }
    function markAsPublished(recordId, platform, now = Date.now()) {
      publishedCache.set(getPublishKey(recordId, platform), createSubmittedEntry(now));
      savePublishedLedger();
    }
    function unmarkAsPublished(recordId, platform) {
      const key = getPublishKey(recordId, platform);
      if (!publishedCache.has(key)) return;
      publishedCache.delete(key);
      savePublishedLedger();
    }
    function getHistoryAccounts(recordId, platform) {
      const entry = publishHistoryCache.get(recordId);
      if (!entry || !Array.isArray(entry[platform])) return [];
      const names = /* @__PURE__ */ new Set();
      for (const item of entry[platform]) {
        const name = String(item?.accountName || "").trim();
        if (name) names.add(name);
      }
      return [...names];
    }
    function appendHistory(recordId, platform, entry) {
      if (!recordId || !platform || !entry) return;
      const existing = publishHistoryCache.get(recordId) || {};
      const list = Array.isArray(existing[platform]) ? existing[platform] : [];
      list.push({
        accountName: String(entry.accountName || "").trim(),
        accountId: entry.accountId || null,
        channel: entry.channel || "\u8681\u5C0F\u4E8C",
        at: entry.at || Date.now(),
        taskId: entry.taskId || null,
        contentHash: entry.contentHash || null
      });
      existing[platform] = list;
      publishHistoryCache.set(recordId, existing);
      savePublishHistory();
    }
    function computeContentHash(record) {
      const normalize = (s) => String(s || "").replace(/\s+/g, "").trim();
      const tokens = (record.attachments || []).map((a) => normalize(a?.file_token || a?.fileToken)).filter(Boolean).sort();
      const text = [
        normalize(record.title),
        normalize(record.description),
        tokens.join(",")
      ].join("\n");
      return crypto.createHash("sha256").update(text).digest("hex");
    }
    async function findRecentTaskByTitleAndAccount(yixiaoerConfig, platformName, title, accountId, accountName, hoursWindow = C1_DEDUP_WINDOW_HOURS, excludedTaskIds = /* @__PURE__ */ new Set()) {
      if (!title) return { found: null, lookupError: null };
      let result;
      let lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          result = { data: await getAllPublishTasks(yixiaoerConfig) };
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, attempt * 1500));
          }
        }
      }
      if (lastErr) {
        const msg = lastErr?.message || "unknown";
        console.warn(`\u26A0\uFE0F C1 \u9884\u67E5\u91CD (${platformName}/${accountName}) \u63A5\u53E3\u8C03\u7528\u5931\u8D25 (3 \u6B21\u91CD\u8BD5\u5747\u5931\u8D25): ${msg}`);
        return { found: null, lookupError: msg };
      }
      try {
        const since = Date.now() - hoursWindow * 60 * 60 * 1e3;
        const records = result?.data || [];
        const normTitle = String(title).trim();
        const normAccountName = String(accountName || "").trim();
        const normAccountId = String(accountId || "").trim();
        const platformAliases = /* @__PURE__ */ new Set([platformName]);
        const ruleKey = normalizePlatform(platformName);
        if (ruleKey && PLATFORM_RULES[ruleKey]?.name) platformAliases.add(PLATFORM_RULES[ruleKey].name);
        const found = records.find((item) => {
          if (excludedTaskIds.has(String(item?.id || "")) || excludedTaskIds.has(String(item?.taskSetId || ""))) return false;
          const itemTitle = item?.title ? String(item.title).trim() : "";
          const sameTitle = itemTitle && itemTitle === normTitle;
          if (!sameTitle) return false;
          const platforms = Array.isArray(item?.platforms) ? item.platforms : [];
          const samePlatform = platforms.length === 0 || platforms.some((p) => platformAliases.has(p));
          if (!samePlatform) return false;
          const itemAccountId = String(item?.platformAccountId || "").trim();
          const itemNickName = String(item?.nickName || "").trim();
          const sameAccount = normAccountId && itemAccountId === normAccountId || normAccountName && itemNickName === normAccountName;
          if (!sameAccount) return false;
          if (item?.taskSetStatus === "allfailed") {
            console.log(`  \u2139\uFE0F C1 \u547D\u4E2D\u540C\u6807\u9898\u4EFB\u52A1\u4F46\u5DF2\u786E\u8BA4\u5168\u90E8\u5931\u8D25(allfailed)\uFF0C\u5141\u8BB8\u91CD\u65B0\u63D0\u4EA4: taskId=${item?.id || ""} platform=${platformName} account=${accountName}`);
            return false;
          }
          if (!item?.createdAt) return true;
          const createdAt = new Date(item.createdAt).getTime();
          return !Number.isFinite(createdAt) || createdAt < 1e11 || createdAt >= since;
        }) || null;
        return { found, lookupError: null };
      } catch (e) {
        const msg = e?.message || "unknown";
        console.warn(`\u26A0\uFE0F C1 \u9884\u67E5\u91CD (${platformName}/${accountName}) \u63A5\u53E3\u8C03\u7528\u5931\u8D25: ${msg}`);
        return { found: null, lookupError: msg };
      }
    }
    function normalizeTags(tags) {
      const seen = /* @__PURE__ */ new Set();
      const flat = (tags || []).flatMap((tag) => {
        const s = String(tag || "").trim();
        if (!s) return [];
        if (s.includes("#")) {
          return s.split("#").map((t) => t.trim()).filter(Boolean);
        }
        return s.split(/[\n,]+/).map((t) => t.trim()).filter(Boolean);
      });
      return flat.map((tag) => tag.replace(/^#+/, "").trim()).filter(Boolean).filter((tag) => {
        const key = tag.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    function scoreTags(tags, title) {
      return normalizeTags(tags).map((tag) => {
        let score = 0;
        if (title && title.includes(tag)) score += 10;
        if (tag.length <= 4) score += 3;
        if (/[一二三四五六]下|语文|数学|英语|公开课|课件|教案|教学|课堂/.test(tag)) score += 5;
        return { tag, score };
      }).sort((a, b) => b.score - a.score);
    }
    function selectTopTags(tags, title, max) {
      return scoreTags(tags, title).slice(0, max).map((item) => item.tag);
    }
    function selectTagsForPlatform(platformName, tags, title) {
      const cleanTags = normalizeTags(tags);
      if (cleanTags.length === 0) return [];
      if (platformName === "\u6296\u97F3") {
        return selectTopTags(cleanTags, title, 5);
      }
      if (platformName === "\u5C0F\u7EA2\u4E66") {
        return selectTopTags(cleanTags, title, 10);
      }
      return cleanTags;
    }
    function truncateTextByLimit(text, maxLength) {
      const normalized = String(text || "").trim();
      if (!maxLength || normalized.length <= maxLength) {
        return { text: normalized, truncated: false };
      }
      return {
        text: normalized.slice(0, maxLength),
        truncated: true
      };
    }
    function resolveTitleForPlatform(platformName, title) {
      const limit = platformName === "\u5C0F\u7EA2\u4E66" || platformName === "\u6296\u97F3" ? 20 : 50;
      return {
        ...truncateTextByLimit(title, limit),
        limit
      };
    }
    async function validateMusicSelection(platformAccountId, music) {
      if (!music || !music.text) {
        return { valid: false, reason: "\u672A\u8BBE\u7F6E\u9ED8\u8BA4\u914D\u4E50" };
      }
      const { list } = await browseMusic(platformAccountId, { keyword: music.text });
      const candidates = list || [];
      const exact = candidates.find(
        (item) => item.yixiaoerId === music.id || item.yixiaoerName === music.text || item.yixiaoerName?.includes(music.text) || music.text.includes(item.yixiaoerName || "")
      );
      if (!exact) {
        return { valid: false, reason: "\u5F53\u524D\u9ED8\u8BA4\u914D\u4E50\u5728\u5B98\u65B9\u97F3\u4E50\u5E93\u4E2D\u672A\u547D\u4E2D" };
      }
      return {
        valid: true,
        music: {
          id: exact.yixiaoerId,
          text: exact.yixiaoerName,
          raw: exact.raw
        }
      };
    }
    async function getFallbackMusic(platformAccountId) {
      const fallbackKeywords = ["\u7EAF\u97F3\u4E50", "\u8F7B\u97F3\u4E50", "\u6CBB\u6108", "\u70ED\u95E8\u7EAF\u97F3\u4E50", "\u70ED\u6B4C"];
      for (const keyword of fallbackKeywords) {
        const { list } = await browseMusic(platformAccountId, { keyword });
        if (list && list.length > 0) {
          const first = list[0];
          return {
            keyword,
            music: {
              id: first.yixiaoerId,
              text: first.yixiaoerName,
              raw: first.raw
            }
          };
        }
      }
      return null;
    }
    async function resolveDouyinMusic(platformAccountId, music) {
      const validation = await validateMusicSelection(platformAccountId, music);
      if (validation.valid) {
        return {
          music: validation.music,
          source: music ? "default" : "none",
          validDefault: true,
          fallbackUsed: false,
          message: music ? `\u4F7F\u7528\u9ED8\u8BA4\u914D\u4E50: ${validation.music.text}` : "\u672A\u8BBE\u7F6E\u9ED8\u8BA4\u914D\u4E50"
        };
      }
      const fallback = await getFallbackMusic(platformAccountId);
      if (fallback) {
        return {
          music: fallback.music,
          source: "fallback",
          validDefault: false,
          fallbackUsed: true,
          fallbackKeyword: fallback.keyword,
          message: music ? `\u9ED8\u8BA4\u914D\u4E50\u5931\u6548\uFF0C\u5DF2\u81EA\u52A8\u56DE\u9000\u5230${fallback.keyword}: ${fallback.music.text}` : `\u672A\u8BBE\u7F6E\u9ED8\u8BA4\u914D\u4E50\uFF0C\u5DF2\u81EA\u52A8\u4F7F\u7528${fallback.keyword}: ${fallback.music.text}`
        };
      }
      return {
        music: null,
        source: "none",
        validDefault: false,
        fallbackUsed: false,
        message: music ? "\u9ED8\u8BA4\u914D\u4E50\u4E0D\u53EF\u7528\uFF0C\u4E14\u672A\u627E\u5230\u53EF\u56DE\u9000\u97F3\u4E50" : "\u672A\u8BBE\u7F6E\u9ED8\u8BA4\u914D\u4E50\uFF0C\u4E14\u672A\u627E\u5230\u53EF\u56DE\u9000\u97F3\u4E50"
      };
    }
    function resolveAccountIdFromMapping(mapping, cache, platform, name) {
      const direct = mapping?.[platform]?.[name];
      if (direct) return String(direct);
      const target = normalizeAccountAlias(name).toLowerCase();
      for (const [mappedName, id] of Object.entries(mapping?.[platform] || {})) {
        const aliases = [mappedName, ...cache?.[platform]?.[id]?.aliases || []];
        if (target && aliases.some((alias) => normalizeAccountAlias(alias).toLowerCase() === target)) return String(id);
      }
      return "";
    }
    async function publishRecord(record, config, accountMapping, options = {}) {
      const context = options.publishContext;
      if (!context?.store || typeof context.preparePermit !== "function" || typeof context.getLatest !== "function" || typeof context.scopeFor !== "function") {
        throw new Error("\u7F3A\u5C11\u672C\u673A\u53D1\u5E03\u8F6E\u6B21\u548C\u6700\u65B0\u4EBA\u5DE5\u610F\u56FE\u6821\u9A8C\uFF0C\u5DF2\u62D2\u7EDD\u63D0\u4EA4");
      }
      const results = [];
      const yixiaoerConfig = config.yixiaoer || config;
      for (const [platformName, key] of [["\u5C0F\u7EA2\u4E66", "xiaohongshu"], ["\u6296\u97F3", "douyin"]]) {
        const accountName = record[`${key}Account`];
        if (!accountName || record[`${key}Status`] !== "\u5F85\u53D1\u5E03") continue;
        const accountId = resolveAccountIdFromMapping(accountMapping, config.yixiaoerAccountCache, key, accountName);
        let attempt;
        let releaseAccount;
        const scope = context.scopeFor(record, key);
        const base = { platform: platformName, account: accountName, accountId, scope };
        try {
          await context.preparePermit(record.recordId, key);
          if (key === "xiaohongshu" && record.xiaohongshuPublishChannel === "\u6BD4\u7279\u6D4F\u89C8\u5668") throw new Error("\u6BD4\u7279\u6D4F\u89C8\u5668\u53D1\u5E03\u6E20\u9053\u5DF2\u505C\u7528\uFF0C\u8BF7\u4EBA\u5DE5\u6539\u7528\u8681\u5C0F\u4E8C");
          const state = context.store.read(scope);
          const permitId = state.currentPermitId;
          if (!permitId || state.frozen) throw new Error("\u6CA1\u6709\u5DF2\u6279\u51C6\u7684\u65B0\u53D1\u5E03\u8F6E\u6B21\uFF0C\u6216\u53D1\u5E03\u4E8B\u5B9E\u5DF2\u51BB\u7ED3");
          if (state.permits[permitId].attemptId) {
            const saved = state.attempts[state.permits[permitId].attemptId];
            results.push({ ...base, success: saved.state === "published", finalized: saved.state === "published", skipped: true, attemptId: saved.attemptId, permitId, pendingVerification: !["published", "failed_confirmed"].includes(saved.state) });
            continue;
          }
          if (isAlreadyPublished(record.recordId, platformName) && !state.baseline && !Object.keys(state.attempts).length) throw new Error("\u65E7\u8D26\u672C\u4E8B\u5B9E\u7F3A\u5C11\u670D\u52A1\u7AEF\u5DF2\u53D1\u5E03\u57FA\u7EBF\uFF0C\u4E0D\u80FD\u89E3\u9664\u65E7\u4FDD\u62A4");
          if (Object.values(state.attempts).some((a) => !["published", "failed_confirmed"].includes(a.state))) throw new Error("\u65E7\u8F6E\u53D1\u5E03\u7ED3\u679C\u5C1A\u672A\u660E\u786E\uFF0C\u7981\u6B62\u65B0\u8F6E\u63D0\u4EA4");
          const history = getHistoryAccounts(record.recordId, platformName);
          if (history.length && !history.includes(accountName.trim())) throw new Error("\u5386\u53F2\u53D1\u5E03\u8D26\u53F7\u4E0E\u5F53\u524D\u8D26\u53F7\u4E0D\u540C\uFF0C\u7981\u6B62\u8DE8\u8D26\u53F7\u91CD\u53D1");
          const contentHash = computeContentHash(record);
          if (findCrossRecordByContentHash(record.recordId, platformName, contentHash)) throw new Error("\u5185\u5BB9\u5DF2\u5B58\u5728\u5176\u4ED6\u8BB0\u5F55\u53D1\u5E03\u4E8B\u5B9E\uFF0C\u7981\u6B62\u91CD\u590D\u53D1\u5E03");
          if (!accountId || !await validateAccount(accountId)) throw new Error("\u53D1\u5E03\u8D26\u53F7\u672A\u6620\u5C04\u6216\u5DF2\u7ECF\u5931\u6548");
          const titleMeta = resolveTitleForPlatform(platformName, record.title);
          const latestSnapshot = async () => {
            await context.preparePermit(record.recordId, key);
            await options.beforeSubmit?.(platformName, accountName);
            const fresh = await context.getLatest(record.recordId, key);
            if (!fresh || fresh[`${key}Account`] !== accountName) throw new Error("\u63D0\u4EA4\u524D\u8D26\u53F7\u6216\u4EBA\u5DE5\u610F\u56FE\u5DF2\u53D8\u5316");
            const mapped = context.resolveAccountId ? context.resolveAccountId(key, fresh[`${key}Account`]) : resolveAccountIdFromMapping(accountMapping, config.yixiaoerAccountCache, key, fresh[`${key}Account`]);
            if (mapped !== accountId || computeContentHash(fresh) !== contentHash) throw new Error("\u63D0\u4EA4\u524D\u8D26\u53F7\u6620\u5C04\u6216\u5185\u5BB9\u5DF2\u53D8\u5316");
            return { status: fresh[`${key}Status`], accountName, accountId, contentHash, publishTimeMs: new Date(fresh.publishTime).getTime(), observedVersion: fresh.serverModifiedTime ?? fresh.modifiedTime ?? null };
          };
          const knownTerminal = new Set(Object.values(state.attempts).filter((a) => ["published", "failed_confirmed"].includes(a.state) && a.taskId).map((a) => String(a.taskId)));
          const lookup = await findRecentTaskByTitleAndAccount(yixiaoerConfig, platformName, titleMeta.text, accountId, accountName, C1_DEDUP_WINDOW_HOURS, knownTerminal);
          if (lookup.lookupError) throw new Error("\u9632\u91CD\u590D\u4EFB\u52A1\u67E5\u8BE2\u5931\u8D25\uFF0C\u672C\u8F6E\u4E0D\u63D0\u4EA4");
          if (lookup.found) {
            attempt = context.store.claim(scope, permitId, await latestSnapshot());
            context.store.recordUnknown(scope, attempt.attemptId, `\u8681\u5C0F\u4E8C\u5B58\u5728\u5C1A\u672A\u5F52\u5C5E\u672C\u8F6E\u7684\u540C\u8D26\u53F7\u4EFB\u52A1\uFF1A${extractTaskMeta(lookup.found).taskId || "\u65E0\u7ED3\u6784\u5316ID"}`);
            throw new Error("\u8681\u5C0F\u4E8C\u5B58\u5728\u5C1A\u672A\u5F52\u5C5E\u672C\u8F6E\u7684\u540C\u8D26\u53F7\u4EFB\u52A1\uFF0C\u5DF2\u6301\u4E45\u51BB\u7ED3\uFF0C\u4E0D\u5192\u8BA4\u672C\u8F6E\u6210\u529F");
          }
          const lockKey = `${accountId}:${platformName}`;
          while (inFlightAccountLocks.has(lockKey)) await inFlightAccountLocks.get(lockKey);
          inFlightAccountLocks.set(lockKey, new Promise((resolve) => {
            releaseAccount = resolve;
          }));
          const beforeSubmit = async () => {
            const snapshot = await latestSnapshot();
            attempt = context.store.claim(scope, permitId, snapshot);
            context.store.beginSubmission(scope, attempt.attemptId, snapshot);
          };
          const accepted = (data) => {
            const taskId = extractTaskMeta(data).taskId;
            if (!taskId) {
              context.store.recordUnknown(scope, attempt.attemptId, "\u8681\u5C0F\u4E8C\u63A5\u6536\u54CD\u5E94\u6CA1\u6709\u7ED3\u6784\u5316\u4EFB\u52A1ID");
              throw new Error("\u63A5\u6536\u4E8B\u5B9E\u7F3A\u5C11\u4EFB\u52A1ID\uFF0C\u5DF2\u51BB\u7ED3\u5F85\u6838\u9A8C");
            }
            context.store.recordAccepted(scope, attempt.attemptId, { taskId });
          };
          const musicMeta = platformName === "\u6296\u97F3" ? await resolveDouyinMusic(accountId, config.defaultMusic || null) : null;
          const result = await publishContent({
            teamId: yixiaoerConfig.teamId,
            platforms: [platformName],
            publishType: record.contentType === "\u89C6\u9891" ? "video" : "imageText",
            platformAccountId: accountId,
            title: titleMeta.text,
            description: record.description || void 0,
            imagePaths: record.imagePaths,
            tags: selectTagsForPlatform(platformName, record.tags, record.title),
            music: musicMeta?.music || null,
            rules: config.rules || {},
            clientId: yixiaoerConfig.clientId,
            publishChannel: yixiaoerConfig.clientId ? "local" : "cloud",
            videoPath: record.videoPath,
            coverPath: record.coverPath,
            videoDuration: record.videoDuration,
            videoSize: record.videoSize,
            _permitGate: { grant: SUBMISSION_GRANT, beforeSubmit, accepted }
          });
          results.push({ ...base, success: true, finalized: false, permitId, attemptId: attempt.attemptId, taskMeta: extractTaskMeta(result.data), publishMode: "\u8681\u5C0F\u4E8C", titleMeta });
        } catch (error) {
          if (attempt) {
            try {
              const saved = context.store.read(scope).attempts[attempt.attemptId];
              if (!["published", "failed_confirmed", "accepted"].includes(saved.state)) context.store.recordUnknown(scope, attempt.attemptId, error.message);
            } catch (storageError) {
              error = new Error(`${error.message}\uFF1B\u4E8B\u5B9E\u4FDD\u5B58\u5F02\u5E38\uFF0C\u5DF2\u51BB\u7ED3\uFF1A${storageError.message}`);
            }
          }
          results.push({ ...base, success: false, finalized: false, deferred: !attempt, pendingVerification: Boolean(attempt), attemptId: attempt?.attemptId, permitId: attempt?.permitId, error: error.message });
        } finally {
          if (releaseAccount) {
            inFlightAccountLocks.delete(`${accountId}:${platformName}`);
            releaseAccount();
          }
        }
      }
      return results;
    }
    module2.exports = {
      ensureLogin,
      getAccountList,
      validateAccount,
      getPublishRecords,
      getTaskSetStatus,
      classifyTaskStatus,
      getAccountAliasIndex,
      collectAccountAliases,
      resolveAccountIdFromMapping,
      resetRuntimeState,
      searchMusic: searchMusicGeneral,
      // 导出通用搜索函数
      searchMusicByAccount: searchMusic,
      // 保留原函数
      browseMusicByAccount: browseMusic,
      autoSearchMusic,
      getMusicCategories,
      publishContent,
      publishRecord,
      selectTopTags,
      selectTagsForPlatform,
      validateMusicSelection,
      resolveDouyinMusic,
      // 暴露给 scheduler/server 使用，供"飞书状态成功后再写本地账本"的新顺序
      markAsPublished,
      unmarkAsPublished,
      isAlreadyPublished,
      appendHistory,
      getHistoryAccounts,
      computeContentHash,
      // 富文本描述构造（供测试使用）
      escapeHtml,
      escapeHtmlAttr,
      buildRichTopicDescription
    };
    loadPublishedLedger();
    loadPublishHistory();
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/platform-reservations.js
var require_platform_reservations = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/platform-reservations.js"(exports2, module2) {
    var ACTIVE_PUBLISH_STATUSES = /* @__PURE__ */ new Set(["\u5F85\u5904\u7406", "\u5F85\u53D1\u5E03", "\u53D1\u5E03\u4E2D"]);
    var MIN_RESERVATION_TIME = Date.UTC(2e3, 0, 1);
    var MAX_RESERVATION_TIME = Date.UTC(2100, 0, 1);
    var PLATFORM_BY_LABEL = { \u5C0F\u7EA2\u4E66: "xiaohongshu", \u6296\u97F3: "douyin" };
    var PLATFORM_FIELDS = {
      xiaohongshu: { account: "xiaohongshuAccount", status: "xiaohongshuStatus" },
      douyin: { account: "douyinAccount", status: "douyinStatus" }
    };
    function toTimestamp(value) {
      let timestamp = null;
      if (value instanceof Date) {
        timestamp = value.getTime();
      } else if (typeof value === "number") {
        timestamp = value;
      } else {
        const text = String(value ?? "").trim();
        if (!text) return null;
        const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?$/.test(text) ? text.replace(" ", "T") : text;
        timestamp = new Date(normalized).getTime();
      }
      if (!Number.isFinite(timestamp)) return null;
      if (timestamp < MIN_RESERVATION_TIME || timestamp >= MAX_RESERVATION_TIME) return null;
      return timestamp;
    }
    function formatMinute(timestamp) {
      const date = new Date(timestamp);
      const pad = (value) => String(value).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    function truncateToMinute(timestamp) {
      return Math.floor(timestamp / 6e4) * 6e4;
    }
    function resolveCandidatePlatforms(record) {
      const label = String(record?.platform ?? "").trim();
      if (label) {
        const platform = PLATFORM_BY_LABEL[label];
        return platform ? [platform] : [];
      }
      return ["xiaohongshu", "douyin"];
    }
    function collectPlatformReservations({ feishuRecords, windowStart, windowEnd, authorizedAccountsByPlatform } = {}) {
      const hasWindow = Number.isFinite(windowStart) && Number.isFinite(windowEnd);
      const seen = /* @__PURE__ */ new Map();
      for (const record of Array.isArray(feishuRecords) ? feishuRecords : []) {
        if (!record || typeof record !== "object") continue;
        const timestamp = toTimestamp(record.publishTime);
        if (timestamp === null) continue;
        const minuteTimestamp = truncateToMinute(timestamp);
        if (hasWindow && (minuteTimestamp < windowStart || minuteTimestamp > windowEnd)) continue;
        for (const platform of resolveCandidatePlatforms(record)) {
          const fields = PLATFORM_FIELDS[platform];
          const account = String(record[fields.account] ?? "").trim();
          if (!account) continue;
          const status = String(record[fields.status] ?? "").trim();
          if (!ACTIVE_PUBLISH_STATUSES.has(status)) continue;
          const authorized = authorizedAccountsByPlatform?.[platform]?.has(account) ?? true;
          if (status !== "\u53D1\u5E03\u4E2D" && !authorized) continue;
          const key = `${platform}\0${account.toLowerCase()}\0${minuteTimestamp}`;
          if (seen.has(key)) continue;
          seen.set(key, {
            platform,
            account,
            publishTime: formatMinute(minuteTimestamp),
            timestamp: minuteTimestamp
          });
        }
      }
      return [...seen.values()].sort((a, b) => a.timestamp - b.timestamp || a.platform.localeCompare(b.platform) || a.account.localeCompare(b.account));
    }
    function collectIndexedPublishedTimeReservations({ topicIndex, history } = {}) {
      const indexedRecords = topicIndex?.records && typeof topicIndex.records === "object" ? topicIndex.records : {};
      const platformDefs = [
        { platform: "xiaohongshu", historyKey: "\u5C0F\u7EA2\u4E66" },
        { platform: "douyin", historyKey: "\u6296\u97F3" }
      ];
      const seen = /* @__PURE__ */ new Map();
      for (const recordId of Object.keys(indexedRecords)) {
        const recordHistory = history?.[recordId];
        if (recordHistory === void 0) continue;
        if (!recordHistory || typeof recordHistory !== "object" || Array.isArray(recordHistory)) {
          throw new Error(`\u53D1\u5E03\u5386\u53F2 ${recordId} \u65E0\u6548\uFF1A\u8BB0\u5F55\u5FC5\u987B\u662F\u5BF9\u8C61`);
        }
        for (const { platform, historyKey } of platformDefs) {
          const entries = recordHistory[historyKey];
          if (entries === void 0) continue;
          if (!Array.isArray(entries)) throw new Error(`\u53D1\u5E03\u5386\u53F2 ${recordId}.${historyKey} \u65E0\u6548\uFF1A\u5FC5\u987B\u662F\u6570\u7EC4`);
          for (const [index, entry] of entries.entries()) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              throw new Error(`\u53D1\u5E03\u5386\u53F2 ${recordId}.${historyKey}[${index}] \u65E0\u6548\uFF1A\u5FC5\u987B\u662F\u5BF9\u8C61`);
            }
            const account = String(entry.accountName ?? "").trim();
            const timestamp = toTimestamp(entry.at);
            if (!account || timestamp === null) {
              throw new Error(`\u53D1\u5E03\u5386\u53F2 ${recordId}.${historyKey}[${index}] \u7F3A\u5C11\u5408\u6CD5\u8D26\u53F7\u6216\u53D1\u5E03\u65F6\u95F4`);
            }
            const minuteTimestamp = truncateToMinute(timestamp);
            const key = `${platform}\0${account.toLowerCase()}\0${minuteTimestamp}`;
            seen.set(key, { platform, account, publishTime: formatMinute(minuteTimestamp), timestamp: minuteTimestamp });
          }
        }
      }
      return [...seen.values()];
    }
    function mergeTimeReservations(...sources) {
      const merged = /* @__PURE__ */ new Map();
      for (const item of sources.flat()) {
        if (!item) continue;
        const timestamp = Number.isFinite(item.timestamp) ? item.timestamp : toTimestamp(item.publishTime);
        if (timestamp === null) continue;
        const key = `${item.platform}\0${String(item.account).trim().toLowerCase()}\0${truncateToMinute(timestamp)}`;
        merged.set(key, item);
      }
      return [...merged.values()];
    }
    function buildBatchWindow(timestamps, marginMinutes) {
      const values = (Array.isArray(timestamps) ? timestamps : []).filter(Number.isFinite);
      if (values.length === 0) return null;
      const margin = Number(marginMinutes);
      if (!Number.isFinite(margin) || margin <= 0) {
        throw new Error(`buildBatchWindow \u9700\u8981\u6B63\u6574\u6570 marginMinutes\uFF0C\u5B9E\u9645\u4E3A ${marginMinutes}`);
      }
      const marginMs = margin * 60 * 1e3;
      return {
        windowStart: Math.min(...values) - marginMs,
        windowEnd: Math.max(...values) + marginMs
      };
    }
    var DATE_RE = /(\d{4})-(\d{2})-(\d{2})/;
    var HHMM_RE = /(\d{1,2}):(\d{2})/g;
    function slotBoundsToTimestamps(value) {
      let text;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const date = String(value.date ?? "").trim();
        const start = String(value.start ?? "").trim();
        const end = String(value.end ?? "").trim();
        if (!date) return [];
        text = `${date} ${start}-${end}`.trim();
      } else {
        text = String(value ?? "").trim();
      }
      const dateMatch = text.match(DATE_RE);
      if (!dateMatch) return [];
      const [year, month, day] = [Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3])];
      const times = [];
      HHMM_RE.lastIndex = 0;
      let match;
      while ((match = HHMM_RE.exec(text.slice(dateMatch.index + dateMatch[0].length))) !== null) {
        const hour = Number(match[1]);
        const minute = Number(match[2]);
        if (hour > 23 || minute > 59) continue;
        times.push(new Date(year, month - 1, day, hour, minute, 0, 0).getTime());
      }
      if (times.length === 0) {
        times.push(new Date(year, month - 1, day, 0, 0, 0, 0).getTime());
        times.push(new Date(year, month - 1, day, 23, 59, 0, 0).getTime());
      }
      return times.filter(Number.isFinite);
    }
    function collectPlanTimestamps(payload) {
      const timestamps = [];
      const sources = [payload?.timeSlots, payload?.timeWindows];
      for (const source of sources) {
        if (!source || typeof source !== "object" || Array.isArray(source)) continue;
        for (const entries of Object.values(source)) {
          for (const entry of Array.isArray(entries) ? entries : []) {
            timestamps.push(...slotBoundsToTimestamps(entry));
          }
        }
      }
      return timestamps;
    }
    module2.exports = {
      ACTIVE_PUBLISH_STATUSES,
      collectPlatformReservations,
      collectIndexedPublishedTimeReservations,
      mergeTimeReservations,
      buildBatchWindow,
      collectPlanTimestamps
    };
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/publish-attempts.js
var require_publish_attempts = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/publish-attempts.js"(exports2, module2) {
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const TERMINAL_STATES = /* @__PURE__ */ new Set(["published", "failed_confirmed"]);
    const VALIDATION_CODES = /* @__PURE__ */ new Set(["INVALID_INTENT", "STALE_INTENT", "PERMIT_MISSING", "PERMIT_SUPERSEDED", "PERMIT_USED", "OLD_UNRESOLVED", "NOT_DUE", "NOT_PENDING", "SNAPSHOT_CHANGED", "ATTEMPT_MISSING", "INVALID_STATE", "BASELINE_MISSING", "VERSION_UNPROVEN"]);
    class PublishAttemptError extends Error {
      constructor(code, message) {
        super(message);
        this.code = code;
      }
    }
    function reject(code, message) {
      throw new PublishAttemptError(code, message);
    }
    function hash(value) {
      return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
    }
    function normalizeScope(scope) {
      const result = {};
      for (const key of ["baseToken", "tableId", "recordId", "platform"]) {
        if (typeof scope?.[key] !== "string" || !scope[key].trim()) reject("INVALID_INTENT", `\u53D1\u5E03\u5F52\u5C5E\u7F3A\u5C11 ${key}`);
        result[key] = scope[key].trim();
      }
      return result;
    }
    function validateSnapshot(snapshot, now) {
      if (snapshot?.status !== "\u5F85\u53D1\u5E03") reject("NOT_PENDING", "\u4EBA\u5DE5\u610F\u56FE\u5DF2\u7ECF\u4E0D\u662F\u5F85\u53D1\u5E03");
      if (!Number.isFinite(snapshot.publishTimeMs) || snapshot.publishTimeMs <= 0 || snapshot.publishTimeMs > now) reject("NOT_DUE", "\u53D1\u5E03\u65F6\u95F4\u65E0\u6548\u6216\u5C1A\u672A\u5230\u671F");
      for (const key of ["accountId", "accountName", "contentHash"]) {
        if (typeof snapshot[key] !== "string" || !snapshot[key].trim()) reject("SNAPSHOT_CHANGED", `\u53D1\u5E03\u5FEB\u7167\u7F3A\u5C11 ${key}`);
      }
      return { status: snapshot.status, publishTimeMs: snapshot.publishTimeMs, accountId: snapshot.accountId, accountName: snapshot.accountName, contentHash: snapshot.contentHash, observedVersion: snapshot.observedVersion ?? null };
    }
    class PublishAttemptsStore {
      constructor(root, { now = Date.now } = {}) {
        if (typeof root !== "string" || !path.isAbsolute(root)) throw new Error("\u53D1\u5E03\u5C1D\u8BD5\u76EE\u5F55\u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84");
        this.root = root;
        this.now = now;
        this.abandonedLocks = /* @__PURE__ */ new Set();
        this.abandonedRecoveries = /* @__PURE__ */ new Set();
        fs.mkdirSync(root, { recursive: true });
        this._syncDirectory(path.dirname(root));
      }
      _paths(scope) {
        const normalized = normalizeScope(scope);
        const dir = path.join(this.root, hash(normalized));
        return { scope: normalized, dir, state: path.join(dir, "state.json"), lock: path.join(this.root, "mutation.lock") };
      }
      _syncDirectory(dir) {
        if (process.platform === "win32") return;
        const fd = fs.openSync(dir, "r");
        try {
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }
      _read(paths) {
        if (!fs.existsSync(paths.state)) {
          if (fs.existsSync(paths.dir)) reject("STORAGE_CORRUPT", "\u65E2\u6709\u53D1\u5E03\u76EE\u5F55\u7F3A\u5C11\u4E8B\u5B9E\u6587\u4EF6\uFF0C\u7981\u6B62\u91CD\u65B0\u521D\u59CB\u5316");
          return { schema: 1, scope: paths.scope, currentPermitId: null, permits: {}, attempts: {} };
        }
        let state;
        try {
          state = JSON.parse(fs.readFileSync(paths.state, "utf8"));
        } catch (_) {
          reject("STORAGE_CORRUPT", "\u53D1\u5E03\u4E8B\u5B9E\u6587\u4EF6\u65E0\u6CD5\u8BFB\u53D6\uFF0C\u5DF2\u51BB\u7ED3");
        }
        if (state?.schema !== 1 || hash(state.scope) !== hash(paths.scope) || !state.permits || typeof state.permits !== "object" || Array.isArray(state.permits) || !state.attempts || typeof state.attempts !== "object" || Array.isArray(state.attempts)) reject("STORAGE_CORRUPT", "\u53D1\u5E03\u4E8B\u5B9E\u683C\u5F0F\u6216\u5F52\u5C5E\u4E0D\u4E00\u81F4\uFF0C\u5DF2\u51BB\u7ED3");
        if (state.currentPermitId !== null && !state.permits[state.currentPermitId]) reject("STORAGE_CORRUPT", "\u5F53\u524D\u8BB8\u53EF\u4E0D\u5B58\u5728\uFF0C\u5DF2\u51BB\u7ED3");
        for (const [id, permit] of Object.entries(state.permits)) {
          if (!permit || permit.permitId !== id || !["initial", "baseline", "manual"].includes(permit.source) || permit.attemptId && !state.attempts[permit.attemptId]) reject("STORAGE_CORRUPT", "\u8BB8\u53EF\u8BB0\u5F55\u65E0\u6548\uFF0C\u5DF2\u51BB\u7ED3");
        }
        for (const [id, attempt] of Object.entries(state.attempts)) {
          if (!attempt || attempt.attemptId !== id || !state.permits[attempt.permitId] || !["claimed", "submitting", "accepted", "unknown", ...TERMINAL_STATES].includes(attempt.state)) reject("STORAGE_CORRUPT", "\u53D1\u5E03\u5C1D\u8BD5\u683C\u5F0F\u65E0\u6548\uFF0C\u5DF2\u51BB\u7ED3");
        }
        if (state.baseline) {
          const owner = state.attempts[state.baseline.attemptId];
          if (!Number.isSafeInteger(state.baseline.version) || state.baseline.version <= 0 || owner?.state !== "published" || owner.permitId !== state.baseline.permitId || state.baseline.consumedByPermit && !state.permits[state.baseline.consumedByPermit]) reject("STORAGE_CORRUPT", "\u72B6\u6001\u57FA\u7EBF\u683C\u5F0F\u6216\u5F52\u5C5E\u4E0D\u5B8C\u6574\uFF0C\u5DF2\u51BB\u7ED3");
        }
        return state;
      }
      read(scope) {
        const paths = this._paths(scope);
        if (fs.existsSync(paths.lock) && fs.existsSync(paths.dir) && !fs.existsSync(paths.state)) reject("SCOPE_FROZEN", "\u53D1\u5E03\u4E8B\u5B9E\u6B63\u5728\u5199\u5165\uFF0C\u8BFB\u53D6\u6682\u7F13");
        const state = this._read(paths);
        return { ...state, frozen: fs.existsSync(paths.lock) };
      }
      _write(paths, state) {
        const tmp = path.join(this.root, "retired-locks", `${paths.owner}.state.tmp`);
        const fd = fs.openSync(tmp, "wx", 384);
        try {
          fs.writeFileSync(fd, JSON.stringify(state));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.mkdirSync(paths.dir, { recursive: true });
        this._syncDirectory(this.root);
        fs.renameSync(tmp, paths.state);
        this._syncDirectory(paths.dir);
      }
      _lockOrigin() {
        const file = path.join(this.root, "lock-origin.json");
        if (!fs.existsSync(file)) {
          const staged = this._stageJson(`${crypto.randomUUID()}.origin.tmp`, { id: crypto.randomUUID() });
          try {
            fs.linkSync(staged, file);
          } catch (error) {
            if (error.code !== "EEXIST") throw error;
          }
          this._syncDirectory(this.root);
        }
        if (!fs.lstatSync(file).isFile()) reject("SCOPE_FROZEN", "\u53D1\u5E03\u9501\u672C\u673A\u6807\u8BC6\u5F02\u5E38\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        let origin;
        try {
          origin = JSON.parse(fs.readFileSync(file, "utf8")).id;
        } catch (_) {
          reject("SCOPE_FROZEN", "\u53D1\u5E03\u9501\u672C\u673A\u6807\u8BC6\u65E0\u6CD5\u8BFB\u53D6\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        }
        if (typeof origin !== "string" || !/^[a-f0-9-]{36}$/.test(origin)) reject("SCOPE_FROZEN", "\u53D1\u5E03\u9501\u672C\u673A\u6807\u8BC6\u65E0\u6548\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        return origin;
      }
      _stageJson(name, value) {
        const file = path.join(this.root, "retired-locks", name);
        const fd = fs.openSync(file, "wx", 384);
        try {
          fs.writeFileSync(fd, JSON.stringify(value));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        return file;
      }
      _claimRecovery(owner) {
        const retired = path.join(this.root, "retired-locks");
        const token = { owner: crypto.randomUUID(), pid: process.pid };
        const staged = this._stageJson(`${token.owner}.recovery.json`, token);
        let file = path.join(retired, `recovery-${owner}.claim`);
        for (; ; ) {
          try {
            fs.linkSync(staged, file);
            return token.owner;
          } catch (error) {
            if (error.code !== "EEXIST") throw error;
          }
          let previous;
          try {
            previous = JSON.parse(fs.readFileSync(file, "utf8"));
          } catch (_) {
            reject("SCOPE_FROZEN", "\u65E7\u9501\u5F52\u6863\u51ED\u636E\u635F\u574F\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
          }
          if (typeof previous.owner !== "string" || !/^[a-f0-9-]{36}$/.test(previous.owner) || !Number.isSafeInteger(previous.pid) || previous.pid <= 0) reject("SCOPE_FROZEN", "\u65E7\u9501\u5F52\u6863\u5F52\u5C5E\u65E0\u6548\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
          if (!this.abandonedRecoveries.has(previous.owner) && !this._processExited(previous.pid)) reject("SCOPE_FROZEN", "\u65E7\u9501\u6B63\u5728\u5F52\u6863\uFF0C\u6682\u7F13\u5904\u7406");
          file = path.join(retired, `recovery-${owner}-${previous.owner}.claim`);
        }
      }
      _processExited(pid) {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          return error.code === "ESRCH";
        }
      }
      _recoverLock(paths, origin) {
        let before;
        try {
          before = fs.lstatSync(paths.lock);
        } catch (error) {
          if (error.code === "ENOENT") return;
          throw error;
        }
        if (!before.isFile() || before.size > 65536) reject("SCOPE_FROZEN", "\u53D1\u5E03\u9501\u683C\u5F0F\u5F02\u5E38\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        const bytes = fs.readFileSync(paths.lock);
        let lock;
        try {
          lock = JSON.parse(bytes);
        } catch (_) {
          reject("SCOPE_FROZEN", "\u53D1\u5E03\u9501\u65E0\u6CD5\u8BC6\u522B\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        }
        if (lock.schema !== 2 || lock.origin !== origin || typeof lock.owner !== "string" || !/^[a-f0-9-]{36}$/.test(lock.owner) || !Number.isSafeInteger(lock.pid) || lock.pid <= 0 || !Number.isFinite(lock.at)) reject("SCOPE_FROZEN", "\u53D1\u5E03\u9501\u5F52\u5C5E\u672A\u786E\u8BA4\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        const transactionFile = path.join(this.root, "retired-locks", `${lock.owner}.transaction.json`);
        let transaction = null;
        if (fs.existsSync(transactionFile)) {
          try {
            transaction = JSON.parse(fs.readFileSync(transactionFile, "utf8"));
          } catch (_) {
            reject("SCOPE_FROZEN", "\u53D1\u5E03\u5199\u5165\u6062\u590D\u51ED\u636E\u635F\u574F\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
          }
          if (transaction.owner !== lock.owner || hash(transaction.scope) !== hash(lock.scope) || !(transaction.beforeHash === null || /^[a-f0-9]{64}$/.test(transaction.beforeHash)) || !/^[a-f0-9]{64}$/.test(transaction.afterHash)) reject("SCOPE_FROZEN", "\u53D1\u5E03\u5199\u5165\u6062\u590D\u51ED\u636E\u65E0\u6548\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        }
        const abandoned = this.abandonedLocks.has(lock.owner);
        if (lock.recoveryBlocked && !transaction || !(abandoned || this._processExited(lock.pid))) reject("SCOPE_FROZEN", "\u53D1\u5E03\u4E8B\u5B9E\u6B63\u5728\u5199\u5165\u6216\u9501\u5F52\u5C5E\u672A\u786E\u8BA4\uFF0C\u6682\u7F13\u5904\u7406");
        const previous = this._paths(lock.scope);
        const emptyNewDirectory = transaction?.beforeHash === null && fs.existsSync(previous.dir) && fs.readdirSync(previous.dir).length === 0;
        if (!emptyNewDirectory) {
          const current = this._read(previous);
          if (transaction) {
            const currentHash = fs.existsSync(previous.state) ? hash(current) : null;
            if (currentHash !== transaction.beforeHash && currentHash !== transaction.afterHash) reject("SCOPE_FROZEN", "\u53D1\u5E03\u4E8B\u5B9E\u4E0E\u5199\u5165\u524D\u540E\u6458\u8981\u5747\u4E0D\u4E00\u81F4\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
          }
        }
        for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
          if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && fs.readdirSync(path.join(this.root, entry.name)).some((name) => /^state\..+\.tmp$/.test(name))) reject("SCOPE_FROZEN", "\u53D1\u5E03\u4E8B\u5B9E\u5B58\u5728\u672A\u5B8C\u6210\u5199\u5165\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
          if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && !(emptyNewDirectory && entry.name === path.basename(previous.dir))) {
            const file = path.join(this.root, entry.name, "state.json");
            let scope;
            try {
              scope = JSON.parse(fs.readFileSync(file, "utf8")).scope;
            } catch (_) {
              reject("STORAGE_CORRUPT", "\u53D1\u5E03\u4E8B\u5B9E\u65E0\u6CD5\u8BFB\u53D6\uFF0C\u5DF2\u51BB\u7ED3");
            }
            if (hash(normalizeScope(scope)) !== entry.name) reject("STORAGE_CORRUPT", "\u53D1\u5E03\u76EE\u5F55\u5F52\u5C5E\u4E0D\u4E00\u81F4\uFF0C\u5DF2\u51BB\u7ED3");
            this._read(this._paths(scope));
          }
        }
        const retired = path.join(this.root, "retired-locks");
        if (fs.existsSync(path.join(retired, `${lock.owner}.json`))) reject("SCOPE_FROZEN", "\u5DF2\u5F52\u6863\u7684\u9501\u88AB\u91CD\u65B0\u6062\u590D\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        const archive = path.join(retired, `recovered-${lock.owner}`);
        if (fs.existsSync(path.join(archive, "mutation.json"))) reject("SCOPE_FROZEN", "\u5DF2\u5F52\u6863\u7684\u9501\u88AB\u91CD\u65B0\u6062\u590D\uFF0C\u9700\u4EBA\u5DE5\u6838\u9A8C");
        const recoveryOwner = this._claimRecovery(lock.owner);
        try {
          fs.mkdirSync(archive, { recursive: true, mode: 448 });
          const current = fs.lstatSync(paths.lock);
          if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev || !fs.readFileSync(paths.lock).equals(bytes) || !(abandoned || this._processExited(lock.pid))) reject("SCOPE_FROZEN", "\u53D1\u5E03\u9501\u5DF2\u53D8\u5316\uFF0C\u6682\u7F13\u5904\u7406");
          if (emptyNewDirectory) fs.renameSync(previous.dir, path.join(archive, "empty-record-directory"));
          fs.renameSync(paths.lock, path.join(archive, "mutation.json"));
          this._syncDirectory(archive);
          this._syncDirectory(retired);
          this._syncDirectory(this.root);
          this.abandonedLocks.delete(lock.owner);
        } catch (error) {
          this.abandonedRecoveries.add(recoveryOwner);
          throw error;
        }
      }
      _mutate(scope, change) {
        const paths = this._paths(scope);
        fs.mkdirSync(path.join(this.root, "retired-locks"), { recursive: true });
        const lock = { schema: 2, origin: this._lockOrigin(), owner: crypto.randomUUID(), pid: process.pid, at: this.now(), scope: paths.scope };
        paths.owner = lock.owner;
        const stagedLock = this._stageJson(`${lock.owner}.lock`, lock);
        try {
          fs.linkSync(stagedLock, paths.lock);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          this._recoverLock(paths, lock.origin);
          try {
            fs.linkSync(stagedLock, paths.lock);
          } catch (retryError) {
            if (retryError.code === "EEXIST") reject("SCOPE_FROZEN", "\u8BB0\u5F55\u53D1\u5E03\u4E8B\u5B9E\u6B63\u5728\u5199\u5165\uFF0C\u6682\u7F13\u5904\u7406");
            throw retryError;
          }
        }
        let mayRelease = false;
        let writeStarted = false;
        let readComplete = false;
        let readStarted = false;
        try {
          this._syncDirectory(this.root);
          readStarted = true;
          const state = this._read(paths);
          readComplete = true;
          const beforeHash = fs.existsSync(paths.state) ? hash(state) : null;
          const result = change(state);
          const transaction = { owner: lock.owner, scope: paths.scope, beforeHash, afterHash: hash(state) };
          const journal = this._stageJson(`${lock.owner}.transaction.tmp`, transaction);
          fs.renameSync(journal, path.join(this.root, "retired-locks", `${lock.owner}.transaction.json`));
          this._syncDirectory(path.join(this.root, "retired-locks"));
          writeStarted = true;
          this._write(paths, state);
          mayRelease = true;
          return result;
        } catch (error) {
          mayRelease = !readStarted || VALIDATION_CODES.has(error.code) || readComplete && !writeStarted && !(error instanceof PublishAttemptError);
          if (!mayRelease && writeStarted) {
            this.abandonedLocks.add(lock.owner);
          }
          throw error;
        } finally {
          if (mayRelease) {
            try {
              fs.renameSync(paths.lock, path.join(this.root, "retired-locks", `${lock.owner}.json`));
              this._syncDirectory(this.root);
            } catch (error) {
              if (fs.existsSync(paths.lock)) this.abandonedLocks.add(lock.owner);
              throw error;
            }
          }
        }
      }
      issuePermit(scope, intent) {
        if (intent?.source !== "manual" || typeof intent.intentId !== "string" || !intent.intentId.trim()) reject("INVALID_INTENT", "\u660E\u786E\u65B0\u8F6E\u9700\u8981\u7A33\u5B9A\u64CD\u4F5C\u952E");
        return this._mutate(scope, (state) => {
          const permitId = hash({ scope: state.scope, source: "manual", intentId: intent.intentId });
          if (state.permits[permitId]) return state.permits[permitId];
          if (Object.values(state.attempts).some((a) => !TERMINAL_STATES.has(a.state))) reject("OLD_UNRESOLVED", "\u524D\u8F6E\u7ED3\u679C\u4E0D\u660E\uFF0C\u65B0\u64CD\u4F5C\u4E0D\u80FD\u89E3\u9664\u51BB\u7ED3");
          const previous = Object.values(state.attempts).at(-1);
          const permit = this._newPermit(state, permitId, {
            source: "manual",
            intentId: intent.intentId,
            previousAttemptId: previous?.attemptId || null,
            baselineVersion: state.baseline?.version ?? null,
            baselineAttemptId: state.baseline?.attemptId || null
          });
          if (state.baseline) state.baseline.consumedByPermit = permitId;
          return permit;
        });
      }
      _newPermit(state, permitId, evidence) {
        const permit = { permitId, round: Object.keys(state.permits).length + 1, ...evidence, issuedAt: this.now(), attemptId: null };
        state.permits[permitId] = permit;
        state.currentPermitId = permitId;
        return permit;
      }
      observeRecord(scope, { status, modifiedTime }, { legacyPublished = false } = {}) {
        return this._mutate(scope, (state) => {
          if (Object.values(state.attempts).some((a) => !TERMINAL_STATES.has(a.state))) return state.permits[state.currentPermitId] || null;
          if (status !== "\u5F85\u53D1\u5E03") return state.permits[state.currentPermitId] || null;
          const current = state.permits[state.currentPermitId];
          if (current?.source === "manual" && !current.attemptId && (!legacyPublished || Object.keys(state.attempts).length)) return current;
          if (state.baseline) {
            if (!Number.isSafeInteger(modifiedTime) || modifiedTime <= state.baseline.version) reject("VERSION_UNPROVEN", "\u8FD9\u6761\u65E7\u8BB0\u5F55\u7684\u72B6\u6001\u7248\u672C\u7F3A\u5931\u3001\u76F8\u540C\u6216\u5012\u9000\uFF0C\u6682\u4E0D\u91CD\u53D1");
            if (state.baseline.consumedByPermit) return state.permits[state.currentPermitId] || null;
            const evidence = { source: "baseline", baselineVersion: state.baseline.version, baselineAttemptId: state.baseline.attemptId };
            const permitId2 = hash({ scope: state.scope, ...evidence });
            const permit = state.permits[permitId2] || this._newPermit(state, permitId2, evidence);
            state.baseline.consumedByPermit = permitId2;
            return permit;
          }
          if (legacyPublished || Object.values(state.attempts).some((a) => a.state === "published")) reject("BASELINE_MISSING", "\u8FD9\u6761\u65E7\u8BB0\u5F55\u7F3A\u5C11\u5DF2\u786E\u8BA4\u7684\u670D\u52A1\u7AEF\u5DF2\u53D1\u5E03\u57FA\u7EBF\uFF0C\u6682\u4E0D\u81EA\u52A8\u91CD\u53D1");
          const permitId = hash({ scope: state.scope, source: "initial" });
          if (state.permits[permitId]) return state.permits[state.currentPermitId] || state.permits[permitId];
          if (Object.keys(state.attempts).length) return state.permits[state.currentPermitId] || null;
          return this._newPermit(state, permitId, { source: "initial" });
        });
      }
      recordStatusObservation(scope, attemptId, snapshot) {
        return this._mutate(scope, (state) => {
          const attempt = this._attempt(state, attemptId);
          if (state.currentPermitId !== attempt.permitId) reject("PERMIT_SUPERSEDED", "\u65E7\u56DE\u6267\u53EA\u4FDD\u7559\u672C\u673A\uFF0C\u4E0D\u8986\u76D6\u65B0\u8F6E");
          const expected = attempt.snapshot;
          if (snapshot.accountName !== expected.accountName || snapshot.accountId !== expected.accountId || snapshot.contentHash !== expected.contentHash || snapshot.publishTimeMs !== expected.publishTimeMs) reject("SNAPSHOT_CHANGED", "\u72B6\u6001\u56DE\u8BFB\u7684\u8D26\u53F7\u3001\u5185\u5BB9\u6216\u6392\u671F\u5DF2\u53D8\u5316");
          if (Number.isSafeInteger(expected.observedVersion) && Number.isSafeInteger(snapshot.observedVersion) && snapshot.observedVersion < expected.observedVersion) reject("VERSION_UNPROVEN", "\u56DE\u8BFB\u6807\u8BB0\u65E9\u4E8E\u672C\u8F6E\u63D0\u4EA4\u89C2\u5BDF\u503C");
          attempt.sync = { state: "synced", at: this.now(), expectedStatus: snapshot.status, expectedVersion: snapshot.observedVersion };
          if (attempt.state === "published" && snapshot.status === "\u5DF2\u53D1\u5E03") {
            if (!Number.isSafeInteger(snapshot.observedVersion) || snapshot.observedVersion <= 0) reject("VERSION_UNPROVEN", "\u5DF2\u53D1\u5E03\u56DE\u8BFB\u7F3A\u5C11\u670D\u52A1\u7AEF\u4FEE\u6539\u65F6\u95F4\uFF0C\u6682\u4E0D\u80FD\u5EFA\u7ACB\u91CD\u53D1\u57FA\u7EBF");
            if (state.baseline?.attemptId === attemptId) return state.baseline;
            if (state.baseline && snapshot.observedVersion <= state.baseline.version) reject("VERSION_UNPROVEN", "\u65B0\u7684\u5DF2\u53D1\u5E03\u7248\u672C\u6CA1\u6709\u524D\u8FDB\uFF0C\u6682\u4E0D\u80FD\u66F4\u65B0\u57FA\u7EBF");
            state.baseline = { version: snapshot.observedVersion, attemptId, permitId: attempt.permitId, consumedByPermit: null, confirmedAt: this.now() };
          }
          return attempt;
        });
      }
      claim(scope, permitId, snapshot) {
        return this._mutate(scope, (state) => {
          const permit = state.permits[permitId];
          if (!permit) reject("PERMIT_MISSING", "\u7F3A\u5C11\u53D1\u5E03\u8BB8\u53EF");
          if (state.currentPermitId !== permitId) reject("PERMIT_SUPERSEDED", "\u8BB8\u53EF\u5DF2\u88AB\u65B0\u7684\u4EBA\u5DE5\u610F\u56FE\u66FF\u6362");
          if (permit.attemptId) reject("PERMIT_USED", "\u8BE5\u53D1\u5E03\u8BB8\u53EF\u5DF2\u5360\u7528");
          if (Object.values(state.attempts).some((a) => !TERMINAL_STATES.has(a.state))) reject("OLD_UNRESOLVED", "\u5148\u524D\u53D1\u5E03\u7ED3\u679C\u5C1A\u672A\u660E\u786E\uFF0C\u5DF2\u51BB\u7ED3\u65B0\u8F6E");
          const savedSnapshot = validateSnapshot(snapshot, this.now());
          if (Object.values(state.attempts).some((a) => a.state === "published" && (a.snapshot.accountName !== savedSnapshot.accountName || a.snapshot.accountId !== savedSnapshot.accountId))) reject("SNAPSHOT_CHANGED", "\u672C\u673A\u5DF2\u786E\u8BA4\u53D1\u5E03\u5230\u5176\u4ED6\u8D26\u53F7\uFF0C\u7981\u6B62\u8DE8\u8D26\u53F7\u65B0\u8F6E");
          for (const other of this.list(true)) {
            if (hash(other.scope) === hash(state.scope) || other.scope.platform !== state.scope.platform) continue;
            if (Object.values(other.attempts).some((a) => a.state !== "failed_confirmed" && a.snapshot?.contentHash === savedSnapshot.contentHash)) reject("OLD_UNRESOLVED", "\u76F8\u540C\u5185\u5BB9\u5DF2\u7531\u5176\u4ED6\u8BB0\u5F55\u5360\u7528\u6216\u53D1\u5E03\uFF0C\u7981\u6B62\u91CD\u590D\u63D0\u4EA4");
          }
          const attemptId = crypto.randomUUID();
          const attempt = { attemptId, permitId, state: "claimed", snapshot: savedSnapshot, taskId: null, createdAt: this.now(), events: [{ state: "claimed", at: this.now() }], sync: { state: "pending" } };
          permit.attemptId = attemptId;
          state.attempts[attemptId] = attempt;
          return attempt;
        });
      }
      beginSubmission(scope, attemptId, freshSnapshot) {
        return this._mutate(scope, (state) => {
          const attempt = this._attempt(state, attemptId);
          if (attempt.state !== "claimed") reject("INVALID_STATE", "\u5C1D\u8BD5\u5DF2\u7ECF\u8FDB\u5165\u63D0\u4EA4\u8FC7\u7A0B\uFF0C\u7981\u6B62\u518D\u6B21\u63D0\u4EA4");
          if (state.currentPermitId !== attempt.permitId) reject("PERMIT_SUPERSEDED", "\u63D0\u4EA4\u524D\u4EBA\u5DE5\u610F\u56FE\u5DF2\u7ECF\u53D8\u5316");
          if (hash(validateSnapshot(freshSnapshot, this.now())) !== hash(attempt.snapshot)) reject("SNAPSHOT_CHANGED", "\u63D0\u4EA4\u524D\u8D26\u53F7\u3001\u5185\u5BB9\u6216\u53D1\u5E03\u65F6\u95F4\u5DF2\u53D8\u5316");
          return this._event(attempt, "submitting");
        });
      }
      _attempt(state, id) {
        const attempt = state.attempts[id];
        if (!attempt) reject("ATTEMPT_MISSING", "\u53D1\u5E03\u5C1D\u8BD5\u4E0D\u5B58\u5728");
        return attempt;
      }
      _event(attempt, next, details = {}) {
        attempt.state = next;
        attempt.events.push({ state: next, at: this.now(), ...details });
        return attempt;
      }
      recordAccepted(scope, attemptId, { taskId, confirmedPublished = false } = {}) {
        return this._mutate(scope, (state) => {
          const attempt = this._attempt(state, attemptId);
          if (!["submitting", "unknown"].includes(attempt.state)) reject("INVALID_STATE", "\u5F53\u524D\u5C1D\u8BD5\u4E0D\u80FD\u91CD\u590D\u63A5\u6536");
          if (!taskId && !confirmedPublished) reject("INVALID_STATE", "\u7F3A\u5C11\u63A5\u6536\u4EFB\u52A1\u6216\u6700\u7EC8\u53D1\u5E03\u8BC1\u636E");
          if (taskId && this.list(true).some((other) => Object.values(other.attempts).some((a) => a.attemptId !== attemptId && String(a.taskId || "") === String(taskId)))) reject("INVALID_STATE", "\u63A5\u6536\u4EFB\u52A1\u5DF2\u7ECF\u5C5E\u4E8E\u5176\u4ED6\u53D1\u5E03\u8F6E\u6B21\uFF0C\u7981\u6B62\u5F52\u7ED9\u5F53\u524D\u8F6E");
          attempt.taskId = taskId ? String(taskId) : null;
          return this._event(attempt, confirmedPublished ? "published" : "accepted", { taskId: attempt.taskId });
        });
      }
      recordRejected(scope, attemptId, { rejectionCode } = {}) {
        return this._mutate(scope, (state) => {
          const attempt = this._attempt(state, attemptId);
          if (attempt.state !== "submitting" || attempt.taskId || rejectionCode === void 0 || rejectionCode === null) reject("INVALID_STATE", "\u660E\u786E\u62D2\u6536\u8BC1\u636E\u4E0D\u5B8C\u6574");
          return this._event(attempt, "failed_confirmed", { rejectionCode: String(rejectionCode) });
        });
      }
      recordUnknown(scope, attemptId, reason) {
        return this._mutate(scope, (state) => {
          const attempt = this._attempt(state, attemptId);
          if (TERMINAL_STATES.has(attempt.state)) reject("INVALID_STATE", "\u5DF2\u660E\u786E\u7684\u7ED3\u679C\u4E0D\u80FD\u9000\u56DE\u4E0D\u660E");
          return this._event(attempt, "unknown", { reason: String(reason || "\u63D0\u4EA4\u7ED3\u679C\u4E0D\u660E") });
        });
      }
      recordFinalOutcome(scope, attemptId, { taskId, outcome } = {}) {
        return this._mutate(scope, (state) => {
          const attempt = this._attempt(state, attemptId);
          if (!TERMINAL_STATES.has(outcome) || !attempt.taskId || String(taskId) !== attempt.taskId) reject("INVALID_STATE", "\u6700\u7EC8\u7ED3\u679C\u5FC5\u987B\u5173\u8054\u672C\u8F6E\u7CBE\u786E\u4EFB\u52A1");
          if (TERMINAL_STATES.has(attempt.state)) {
            if (attempt.state !== outcome) reject("INVALID_STATE", "\u6700\u7EC8\u7ED3\u679C\u51B2\u7A81");
            return attempt;
          }
          return this._event(attempt, outcome, { taskId: attempt.taskId });
        });
      }
      recordSync(scope, attemptId, { success, error = null }) {
        return this._mutate(scope, (state) => {
          const attempt = this._attempt(state, attemptId);
          attempt.sync = { ...attempt.sync, state: success ? "synced" : "failed", at: this.now(), error: success ? null : String(error || "\u7ED3\u679C\u540C\u6B65\u5931\u8D25") };
          return attempt;
        });
      }
      recordRemoteDeletion(scope, attemptId) {
        return this._mutate(scope, (state) => {
          const attempt = this._attempt(state, attemptId);
          if (!["accepted", "unknown", "published", "failed_confirmed"].includes(attempt.state)) reject("INVALID_STATE", "\u5C1A\u65E0\u53EF\u540C\u6B65\u7684\u53D1\u5E03\u7ED3\u679C");
          attempt.sync = { ...attempt.sync, state: "record_deleted", at: this.now(), error: null };
          return attempt;
        });
      }
      list(ownsLock = false) {
        return fs.readdirSync(this.root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)).map((entry) => {
          const statePath = path.join(this.root, entry.name, "state.json");
          if (!fs.existsSync(statePath)) {
            if (!ownsLock && fs.existsSync(path.join(this.root, "mutation.lock"))) reject("SCOPE_FROZEN", "\u53D1\u5E03\u4E8B\u5B9E\u6B63\u5728\u5199\u5165\uFF0C\u8BFB\u53D6\u6682\u7F13");
            reject("STORAGE_CORRUPT", "\u53D1\u5E03\u76EE\u5F55\u7F3A\u5C11\u4E8B\u5B9E\u6587\u4EF6\uFF0C\u5DF2\u51BB\u7ED3");
          }
          let scope;
          try {
            scope = JSON.parse(fs.readFileSync(statePath, "utf8")).scope;
          } catch (_) {
            reject("STORAGE_CORRUPT", "\u53D1\u5E03\u4E8B\u5B9E\u65E0\u6CD5\u8BFB\u53D6\uFF0C\u5DF2\u51BB\u7ED3");
          }
          if (hash(normalizeScope(scope)) !== entry.name) reject("STORAGE_CORRUPT", "\u53D1\u5E03\u76EE\u5F55\u5F52\u5C5E\u4E0D\u4E00\u81F4\uFF0C\u5DF2\u51BB\u7ED3");
          return this.read(scope);
        });
      }
      getProjection(scope, attemptId) {
        const state = this.read(scope);
        const attempt = this._attempt(state, attemptId);
        const labels = { claimed: "\u7B49\u5F85\u6838\u9A8C", submitting: "\u7B49\u5F85\u6838\u9A8C", accepted: "\u5DF2\u63D0\u4EA4", unknown: "\u7B49\u5F85\u6838\u9A8C", published: "\u5DF2\u786E\u8BA4\u53D1\u5E03", failed_confirmed: "\u5DF2\u786E\u8BA4\u5931\u8D25" };
        const lastEvent = attempt.events[attempt.events.length - 1];
        const round = state.permits[attempt.permitId].round;
        return { current: !state.frozen && state.currentPermitId === attempt.permitId, result: { display: `\u7B2C${round}\u8F6E \xB7 ${labels[attempt.state]} \xB7 ${new Date(lastEvent.at).toLocaleString("zh-CN")}`, round, permitId: attempt.permitId, attemptId, state: attempt.state, taskId: attempt.taskId } };
      }
    }
    module2.exports = { PublishAttemptsStore, PublishAttemptError };
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/account-mapping.js
var require_account_mapping = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/account-mapping.js"(exports2, module2) {
    function normalizeAccountAlias(value) {
      return String(value || "").trim();
    }
    function dedupeAliases(values = []) {
      const aliases = [];
      const seen = /* @__PURE__ */ new Set();
      for (const value of values) {
        const alias = normalizeAccountAlias(value);
        if (!alias) continue;
        const key = alias.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        aliases.push(alias);
      }
      return aliases;
    }
    function resolvePlatformKey(input) {
      const platform = normalizeAccountAlias(input);
      if (!platform) return null;
      if (platform === "xiaohongshu" || platform === "\u5C0F\u7EA2\u4E66") return "xiaohongshu";
      if (platform === "douyin" || platform === "\u6296\u97F3") return "douyin";
      return null;
    }
    function resolvePlatformKeyFromAccount(account = {}) {
      return resolvePlatformKey(account.platformName);
    }
    function sameAliases(left = [], right = []) {
      if (left.length !== right.length) return false;
      return left.every((item, index) => item === right[index]);
    }
    function updateYixiaoerAccountCache(config, accounts = [], collectAccountAliases = () => []) {
      config.yixiaoerAccountCache = config.yixiaoerAccountCache || { xiaohongshu: {}, douyin: {} };
      let changed = false;
      for (const account of accounts) {
        const platformKey = resolvePlatformKeyFromAccount(account);
        if (!platformKey || !account.id) continue;
        const aliases = dedupeAliases(collectAccountAliases(account));
        const previous = config.yixiaoerAccountCache[platformKey][account.id];
        const nextEntry = {
          aliases,
          platformName: account.platformName,
          accountName: account.platformAccountName || aliases[0] || "",
          syncedAt: previous?.syncedAt || (/* @__PURE__ */ new Date()).toISOString()
        };
        const hasChanged = !previous || previous.platformName !== nextEntry.platformName || previous.accountName !== nextEntry.accountName || !sameAliases(previous.aliases || [], nextEntry.aliases);
        if (!hasChanged) continue;
        nextEntry.syncedAt = (/* @__PURE__ */ new Date()).toISOString();
        config.yixiaoerAccountCache[platformKey][account.id] = nextEntry;
        changed = true;
      }
      return { changed, cache: config.yixiaoerAccountCache };
    }
    function buildDesiredAccountNamesFromRecords(records = []) {
      const collected = {
        xiaohongshu: [],
        douyin: []
      };
      const seen = {
        xiaohongshu: /* @__PURE__ */ new Set(),
        douyin: /* @__PURE__ */ new Set()
      };
      for (const record of records) {
        const xhs = normalizeAccountAlias(record?.xiaohongshuAccount);
        if (xhs) {
          const key = xhs.toLowerCase();
          if (!seen.xiaohongshu.has(key)) {
            seen.xiaohongshu.add(key);
            collected.xiaohongshu.push(xhs);
          }
        }
        const dy = normalizeAccountAlias(record?.douyinAccount);
        if (dy) {
          const key = dy.toLowerCase();
          if (!seen.douyin.has(key)) {
            seen.douyin.add(key);
            collected.douyin.push(dy);
          }
        }
      }
      return collected;
    }
    function buildAliasIndex(accounts = [], collectAccountAliases = () => []) {
      const index = {
        xiaohongshu: /* @__PURE__ */ new Map(),
        douyin: /* @__PURE__ */ new Map()
      };
      for (const account of accounts) {
        const platformKey = resolvePlatformKeyFromAccount(account);
        if (!platformKey || !account.id) continue;
        const aliases = dedupeAliases([
          account.platformAccountName,
          ...collectAccountAliases(account)
        ]);
        for (const alias of aliases) {
          const key = alias.toLowerCase();
          if (!index[platformKey].has(key)) {
            index[platformKey].set(key, []);
          }
          index[platformKey].get(key).push({
            id: account.id,
            accountName: account.platformAccountName || aliases[0] || "",
            aliases
          });
        }
      }
      return index;
    }
    function collectMappedAccountIds(config = {}) {
      return new Set([
        ...Object.values(config.accountMapping?.xiaohongshu || {}),
        ...Object.values(config.accountMapping?.douyin || {})
      ].filter(Boolean));
    }
    function autoMapAccountMappings(config, desiredNamesByPlatform = {}, accounts = [], collectAccountAliases = () => []) {
      config.accountMapping = config.accountMapping || { xiaohongshu: {}, douyin: {} };
      config.accountMapping.xiaohongshu = config.accountMapping.xiaohongshu || {};
      config.accountMapping.douyin = config.accountMapping.douyin || {};
      const validIdsByPlatform = { xiaohongshu: /* @__PURE__ */ new Set(), douyin: /* @__PURE__ */ new Set() };
      for (const account of accounts) {
        const platformKey = resolvePlatformKeyFromAccount(account);
        if (platformKey && account.id) validIdsByPlatform[platformKey].add(account.id);
      }
      let changed = false;
      for (const platformKey of ["xiaohongshu", "douyin"]) {
        const mapping = config.accountMapping[platformKey];
        for (const [accountName, accountId] of Object.entries(mapping)) {
          if (accountId && !validIdsByPlatform[platformKey].has(accountId)) {
            delete mapping[accountName];
            changed = true;
          }
        }
      }
      const aliasIndex = buildAliasIndex(accounts, collectAccountAliases);
      const added = [];
      for (const platformKey of ["xiaohongshu", "douyin"]) {
        const mapping = config.accountMapping[platformKey];
        const desiredNames = dedupeAliases(desiredNamesByPlatform[platformKey] || []);
        for (const accountName of desiredNames) {
          if (mapping[accountName]) continue;
          const candidates = aliasIndex[platformKey].get(accountName.toLowerCase()) || [];
          const uniqueCandidates = Array.from(new Map(
            candidates.map((candidate) => [candidate.id, candidate])
          ).values());
          if (uniqueCandidates.length !== 1) continue;
          const match = uniqueCandidates[0];
          mapping[accountName] = match.id;
          added.push({
            platformKey,
            accountName,
            accountId: match.id,
            matchedAlias: accountName
          });
          changed = true;
        }
      }
      return {
        changed,
        added,
        mappedIds: collectMappedAccountIds(config)
      };
    }
    module2.exports = {
      normalizeAccountAlias,
      updateYixiaoerAccountCache,
      buildDesiredAccountNamesFromRecords,
      autoMapAccountMappings,
      collectMappedAccountIds,
      resolvePlatformKey,
      resolvePlatformKeyFromAccount
    };
  }
});

// ../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/scheduler.js
var require_scheduler = __commonJS({
  "../teacher/.tmp/english-notes-20261023/rule-change-baseline/zhifa/clean-snapshot/src/scheduler.js"(exports2, module2) {
    var fs = require("fs");
    var path = require("path");
    var FeishuClient = require_feishu();
    var publisher = require_publisher();
    var { PublishAttemptsStore } = require_publish_attempts();
    var { mapWithConcurrency } = require_async_utils();
    var {
      updateYixiaoerAccountCache,
      buildDesiredAccountNamesFromRecords,
      autoMapAccountMappings
    } = require_account_mapping();
    var { getRecordTempDir, isFeishuConfigured, saveConfig, readAiWritingCache, saveAiWritingCache, readPlatformDefaultAuthorization, getRuntimePaths } = require_zhifa_integration_config();
    var { generateContent } = require_zhifa_integration_writing();
    var FEISHU_RECORD_NOT_FOUND = 1254043;
    var DEFAULT_RECENT_RECORD_GUARD_MS = 24 * 60 * 60 * 1e3;
    var SCHEDULE_WINDOW_MS = 24 * 60 * 60 * 1e3;
    var VIDEO_FILE_RE = /\.(mp4|mov|m4v|avi|wmv|flv|mkv|webm|mpeg|mpg|ts|m2ts|rmvb)$/i;
    var Scheduler = class {
      constructor(config) {
        this.config = config;
        this.feishu = new FeishuClient(config.feishu);
        this.publishAttempts = new PublishAttemptsStore(getRuntimePaths().publishAttemptsDir);
        this.running = false;
        this.activePlatforms = ["xiaohongshu"];
        this.feishu.activePlatforms = this.activePlatforms;
        this.scanTimer = null;
        this.scheduledTasks = /* @__PURE__ */ new Map();
        this.logs = [];
        this.maxLogs = 200;
        this.onLog = null;
        this.publishing = false;
        this.activePublishReason = null;
        this.stopRequested = false;
        this.workGeneration = 0;
        this.scanGeneration = null;
        this.activePublishGeneration = null;
        this.pendingPublishRecords = /* @__PURE__ */ new Map();
        this.processingRecordIds = /* @__PURE__ */ new Set();
        this.recentlyPublishedRecords = /* @__PURE__ */ new Map();
        this.currentProgress = {
          active: false,
          stage: "idle",
          title: "",
          recordId: "",
          platform: "",
          account: "",
          detail: "\u7B49\u5F85\u4EFB\u52A1",
          updatedAt: null
        };
      }
      shouldAbortQueuedWork(generation = this.workGeneration) {
        return this.config.isMasterPublisher === false || this.stopRequested || generation !== this.workGeneration;
      }
      getPublishTimeMs(record) {
        if (!record.publishTime) return null;
        const time = new Date(record.publishTime).getTime();
        return Number.isFinite(time) && time >= 1e11 ? time : NaN;
      }
      isRecordDue(record, options = {}) {
        const time = this.getPublishTimeMs(record);
        return Number.isFinite(time) && time > 0 && time <= Date.now();
      }
      async refreshRecordForPublish(record, options) {
        if (this.shouldAbortQueuedWork(options.generation)) return null;
        const latest = await this.loadCurrentPendingRecord(record.recordId, record.platform);
        if (this.shouldAbortQueuedWork(options.generation)) return null;
        const authorized = this.filterAutoPublishRecord(latest);
        if (!authorized || !this.isRecordDue(authorized, options)) return null;
        if (record.xiaohongshuAccount && authorized.xiaohongshuAccount && record.xiaohongshuAccount !== authorized.xiaohongshuAccount || record.douyinAccount && authorized.douyinAccount && record.douyinAccount !== authorized.douyinAccount) return null;
        return authorized;
      }
      log(level, message) {
        const entry = {
          time: (/* @__PURE__ */ new Date()).toLocaleString("zh-CN"),
          level,
          message
        };
        this.logs.push(entry);
        if (this.logs.length > this.maxLogs) this.logs.shift();
        console.log(`[${entry.time}] [${level}] ${message}`);
        if (this.onLog) this.onLog(entry);
      }
      setProgress(progress = {}) {
        this.currentProgress = {
          ...this.currentProgress,
          ...progress,
          updatedAt: (/* @__PURE__ */ new Date()).toLocaleString("zh-CN")
        };
        if (typeof this.onProgress === "function") {
          this.onProgress(this.currentProgress);
        }
      }
      // 从多个时间段生成所有检查时间点
      getAllCheckTimes() {
        const periods = this.config.schedule.periods || [];
        const times = [];
        for (const period of periods) {
          const [startH, startM] = period.startTime.split(":").map(Number);
          const [endH, endM] = period.endTime.split(":").map(Number);
          const interval = period.intervalMinutes || 30;
          const startMin = startH * 60 + startM;
          const endMin = endH * 60 + endM;
          for (let t = startMin; t <= endMin; t += interval) {
            times.push(t);
          }
        }
        return [...new Set(times)].sort((a, b) => a - b);
      }
      getNextCheckTime() {
        const now = new Date(Date.now());
        const currentMinutes = now.getHours() * 60 + now.getMinutes();
        const allTimes = this.getAllCheckTimes();
        if (allTimes.length === 0) {
          const next = new Date(now);
          next.setHours(next.getHours() + 1, 0, 0, 0);
          return next;
        }
        const today = this.formatLocalDate(now);
        for (const t of allTimes) {
          if (t > currentMinutes) {
            const h2 = Math.floor(t / 60);
            const m2 = t % 60;
            const configuredTime2 = /* @__PURE__ */ new Date(`${today}T${String(h2).padStart(2, "0")}:${String(m2).padStart(2, "0")}:00`);
            return new Date(Math.min(configuredTime2.getTime(), now.getTime() + 60 * 60 * 1e3));
          }
        }
        const tomorrow = new Date(now);
        tomorrow.setDate(tomorrow.getDate() + 1);
        const tomorrowStr = this.formatLocalDate(tomorrow);
        const first = allTimes[0];
        const h = Math.floor(first / 60);
        const m = first % 60;
        const configuredTime = /* @__PURE__ */ new Date(`${tomorrowStr}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`);
        return new Date(Math.min(configuredTime.getTime(), now.getTime() + 60 * 60 * 1e3));
      }
      getScheduledTaskKey(recordId, publishTime) {
        const ts = publishTime instanceof Date ? publishTime.getTime() : new Date(publishTime).getTime();
        return `${recordId}:${ts}`;
      }
      clearScheduledTasks() {
        for (const task of this.scheduledTasks.values()) {
          clearTimeout(task.timer);
        }
        this.scheduledTasks.clear();
      }
      formatLocalDate(date) {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const day = String(date.getDate()).padStart(2, "0");
        return `${year}-${month}-${day}`;
      }
      findVideoPath(filePaths = []) {
        return filePaths.find((filePath) => VIDEO_FILE_RE.test(filePath)) || filePaths[0] || null;
      }
      isPlatformPending(status) {
        return status === "\u5F85\u53D1\u5E03";
      }
      recordHasPendingPlatform(record) {
        const xhsPending = record.xiaohongshuAccount && this.isPlatformPending(record.xiaohongshuStatus);
        const dyPending = record.douyinAccount && this.isPlatformPending(record.douyinStatus);
        return Boolean(xhsPending || dyPending);
      }
      recordHasPublishablePlatform(record) {
        return Boolean(this.filterAutoPublishRecord(record));
      }
      isAutoPublishAllowed(platform, account) {
        if (platform !== "xiaohongshu" && platform !== "douyin") return false;
        if (!this.activePlatforms.includes(platform)) return false;
        const authorization = readPlatformDefaultAuthorization(platform);
        if (!authorization.allowed) {
          const label = platform === "douyin" ? "\u6296\u97F3" : "\u5C0F\u7EA2\u4E66";
          this.log("warn", `\u26D4 ${label}\u6388\u6743\u6587\u4EF6 fail-closed\uFF1A${authorization.reason}\uFF08${authorization.accountsPath}\uFF09`);
          return false;
        }
        return typeof account === "string" && authorization.accounts.has(account.trim());
      }
      filterAutoPublishRecord(record) {
        if (!record) return null;
        const xhsPending = record.xiaohongshuAccount && this.isPlatformPending(record.xiaohongshuStatus);
        const dyPending = record.douyinAccount && this.isPlatformPending(record.douyinStatus);
        if (!xhsPending && !dyPending) return null;
        const xhsAllowed = xhsPending && this.isAutoPublishAllowed("xiaohongshu", record.xiaohongshuAccount);
        const dyAllowed = dyPending && this.isAutoPublishAllowed("douyin", record.douyinAccount);
        if (xhsPending && !xhsAllowed) {
          this.log("warn", `\u26D4 \u8D26\u53F7\u767D\u540D\u5355\u62D2\u7EDD\uFF1A\u5C0F\u7EA2\u4E66\u300C${record.xiaohongshuAccount}\u300D\u4E0D\u4F1A\u7531\u77E5\u53D1\u53D1\u5E03\uFF08${record.recordId}\uFF09`);
        }
        if (dyPending && !dyAllowed) {
          this.log("warn", `\u26D4 \u8D26\u53F7\u767D\u540D\u5355\u62D2\u7EDD\uFF1A\u6296\u97F3\u300C${record.douyinAccount}\u300D\u4E0D\u4F1A\u7531\u77E5\u53D1\u53D1\u5E03\uFF08${record.recordId}\uFF09`);
        }
        if (!xhsAllowed && !dyAllowed) return null;
        return {
          ...record,
          xiaohongshuAccount: xhsAllowed ? record.xiaohongshuAccount : "",
          xiaohongshuStatus: xhsAllowed ? record.xiaohongshuStatus : "",
          douyinAccount: dyAllowed ? record.douyinAccount : "",
          douyinStatus: dyAllowed ? record.douyinStatus : ""
        };
      }
      recordHasContent(record) {
        if (!record.title) return false;
        if (!Array.isArray(record.attachments) || record.attachments.length === 0) return false;
        return true;
      }
      async runAiWriting(records) {
        const AI_WINDOW_MS = 24 * 60 * 60 * 1e3;
        const now = Date.now();
        let cache;
        try {
          cache = readAiWritingCache();
        } catch (e) {
          cache = {};
        }
        const recordsWithTopic = records.filter((r) => r.topic);
        if (recordsWithTopic.length > 0 && recordsWithTopic.every((r) => !r.modifiedTime)) {
          this.log("warn", `\u26A0\uFE0F AI \u5199\u4F5C\u5065\u5EB7\u68C0\u67E5\uFF1A${recordsWithTopic.length} \u6761\u5E26\u4E3B\u9898\u8BB0\u5F55\u5168\u90E8\u7F3A modifiedTime\uFF0C\u53EF\u80FD\u98DE\u4E66\u672A\u8FD4\u56DE last_modified_time\u3002\u672C\u8F6E\u56DE\u843D\u7528 createdTime \u5224\u5B9A\u65F6\u95F4\u7A97\u53E3`);
        }
        const candidates = records.filter((r) => {
          if (!r.topic) return false;
          const ts = r.modifiedTime || r.createdTime || 0;
          if (ts > 0 && ts < now - AI_WINDOW_MS) return false;
          const cached = cache[r.recordId];
          if (cached && cached.topic === r.topic) return false;
          return true;
        });
        if (candidates.length === 0) return;
        this.log("info", `\u270D\uFE0F AI \u5199\u4F5C\uFF1A\u53D1\u73B0 ${candidates.length} \u6761\u5F85\u751F\u6210\u8BB0\u5F55`);
        const aiConfig = this.config.aiWriting;
        const tableFieldSetCache = /* @__PURE__ */ new Map();
        const getTableFieldSet = async (platform) => {
          const cacheKey = platform || "__legacy__";
          if (tableFieldSetCache.has(cacheKey)) return tableFieldSetCache.get(cacheKey);
          let set = /* @__PURE__ */ new Set();
          try {
            const fieldNames = await this.feishu.getTableFields(platform || void 0);
            set = new Set(Array.isArray(fieldNames) ? fieldNames : []);
          } catch (_) {
          }
          tableFieldSetCache.set(cacheKey, set);
          return set;
        };
        for (const record of candidates) {
          try {
            const result = await generateContent(aiConfig, record);
            const tagsStr = Array.isArray(result.tags) ? result.tags.join("\n") : "";
            const tableFieldSet = await getTableFieldSet(record.platform);
            const fields = {};
            if (!tableFieldSet.size || tableFieldSet.has("\u6807\u9898")) fields["\u6807\u9898"] = result.title;
            if (!tableFieldSet.size || tableFieldSet.has("\u6B63\u6587")) fields["\u6B63\u6587"] = result.description;
            if (!tableFieldSet.size || tableFieldSet.has("\u6807\u7B7E")) fields["\u6807\u7B7E"] = tagsStr;
            if (Object.keys(fields).length > 0) {
              await this.feishu.updateRecord(record.recordId, fields, record.platform);
            } else if (tableFieldSet.size > 0) {
              this.log("warn", `\u26A0\uFE0F AI \u5199\u4F5C\uFF1A\u98DE\u4E66\u8868\u683C\u4E2D\u672A\u627E\u5230\u300C\u6807\u9898/\u6B63\u6587/\u6807\u7B7E\u300D\u5B57\u6BB5\uFF0C\u751F\u6210\u5185\u5BB9\u65E0\u6CD5\u56DE\u5199\uFF0C\u5DF2\u8DF3\u8FC7\uFF08${record.recordId}\uFF09`);
            }
            record.title = result.title;
            record.description = result.description;
            cache[record.recordId] = { topic: record.topic, generatedAt: (/* @__PURE__ */ new Date()).toISOString() };
            this.log("info", `\u2705 AI \u5199\u4F5C\u5B8C\u6210\uFF1A\u300A${result.title}\u300B`);
          } catch (e) {
            this.log("warn", `\u26A0\uFE0F AI \u5199\u4F5C\u5931\u8D25\uFF08${record.recordId}\uFF09\uFF1A${e.message}`);
          }
        }
        try {
          saveAiWritingCache(cache);
        } catch (e) {
          this.log("warn", `\u26A0\uFE0F AI \u5199\u4F5C\u7F13\u5B58\u4FDD\u5B58\u5931\u8D25\uFF1A${e.message}`);
        }
      }
      shouldUseYixiaoer(record) {
        const xhsNeedsYixiaoer = record.xiaohongshuAccount && this.isPlatformPending(record.xiaohongshuStatus) && record.xiaohongshuPublishChannel !== "\u6BD4\u7279\u6D4F\u89C8\u5668";
        const dyNeedsYixiaoer = record.douyinAccount && this.isPlatformPending(record.douyinStatus);
        return Boolean(xhsNeedsYixiaoer || dyNeedsYixiaoer);
      }
      // 解析备注中的平台发布状态
      parsePlatformStatus(note) {
        const result = { xiaohongshu: null, douyin: null };
        if (!note) return result;
        if (note.includes("\u5C0F\u7EA2\u4E66\u53D1\u5E03\u6210\u529F") || note.includes("\u5C0F\u7EA2\u4E66:\u5DF2\u53D1\u5E03")) result.xiaohongshu = "success";
        if (note.includes("\u6296\u97F3\u53D1\u5E03\u6210\u529F") || note.includes("\u6296\u97F3:\u5DF2\u53D1\u5E03")) result.douyin = "success";
        if (note.includes("\u5C0F\u7EA2\u4E66") && note.includes("\u5931\u8D25")) result.xiaohongshu = result.xiaohongshu || "failed";
        if (note.includes("\u6296\u97F3") && note.includes("\u5931\u8D25")) result.douyin = result.douyin || "failed";
        return result;
      }
      mergeNoteEntry(note, entry) {
        const normalized = (note || "").trim();
        if (!entry) return normalized;
        if (!normalized) return entry;
        if (normalized.includes(entry)) return normalized;
        return `${normalized}
${entry}`;
      }
      formatTaskEntry(result) {
        if (!result || !result.taskMeta) return "";
        const prefix = result.publishMode === "\u6BD4\u7279\u6D4F\u89C8\u5668\u53D1\u5E03" ? "\u6BD4\u7279\u6D4F\u89C8\u5668" : "\u8681\u5C0F\u4E8C";
        const parts = [
          `${result.platform}\u4EFB\u52A1\u5DF2\u63D0\u4EA4(${result.account})`,
          result.publishMode || "",
          result.taskMeta.taskId ? `\u4EFB\u52A1ID:${result.taskMeta.taskId}` : "",
          result.taskMeta.browserId ? `BrowserID:${result.taskMeta.browserId}` : "",
          `\u65F6\u95F4:${(/* @__PURE__ */ new Date()).toLocaleString("zh-CN")}`
        ].filter(Boolean);
        return `${prefix}${parts.join(" | ")}`;
      }
      formatPublishRecordEntry(record, platformName) {
        if (!record) return "";
        const parts = [
          `\u8681\u5C0F\u4E8C\u53D1\u5E03\u8BB0\u5F55`,
          platformName || (Array.isArray(record.platforms) ? record.platforms.join(",") : ""),
          record.nickName ? `\u8D26\u53F7:${record.nickName}` : "",
          record.createdAt ? `\u65F6\u95F4:${new Date(record.createdAt).toLocaleString("zh-CN")}` : "",
          record.id ? `\u8BB0\u5F55ID:${record.id}` : ""
        ].filter(Boolean);
        return parts.join(" | ");
      }
      async findLatestPublishRecord(result, title) {
        if (!result || !result.success || result.skipped) return null;
        if (result.publishMode === "\u6BD4\u7279\u6D4F\u89C8\u5668\u53D1\u5E03") return null;
        try {
          const records = await publisher.getPublishRecords({ page: 1, size: 30 });
          return records.find((item) => {
            const samePlatform = Array.isArray(item.platforms) && item.platforms.includes(result.platform);
            const sameTitle = !title || !item.title || item.title === title;
            const sameAccount = !result.accountId || item.platformAccountId === result.accountId || item.nickName === result.account;
            return samePlatform && sameTitle && sameAccount;
          }) || null;
        } catch (e) {
          this.log("info", `\u26A0\uFE0F \u83B7\u53D6\u8681\u5C0F\u4E8C\u53D1\u5E03\u8BB0\u5F55\u5931\u8D25: ${e.message}`);
          return null;
        }
      }
      requiresYixiaoerLogin(records) {
        return records.some((record) => this.shouldUseYixiaoer(record));
      }
      ensureFeishuConfigured() {
        if (isFeishuConfigured(this.config)) return;
        throw new Error("\u8BF7\u5148\u5728\u201C\u98DE\u4E66\u63A5\u5165\u201D\u9875\u5B8C\u6210 App ID\u3001App Secret\u3001App Token\u3001Table ID \u914D\u7F6E");
      }
      async loadCurrentPendingRecord(recordId, platform) {
        this.ensureFeishuConfigured();
        try {
          const raw = await this.feishu.getRecordById(recordId, platform);
          return raw ? this.feishu.parseRecord(raw) : null;
        } catch (error) {
          if (error.feishuCode === FEISHU_RECORD_NOT_FOUND) return null;
          throw error;
        }
      }
      getPublishConcurrency() {
        return Math.max(1, Number(this.config.rules?.publishRecordConcurrency) || 2);
      }
      getRecentRecordGuardMs() {
        return Math.max(0, Number(this.config.rules?.recentPublishedRecordGuardMs) || DEFAULT_RECENT_RECORD_GUARD_MS);
      }
      pruneRecentlyPublishedRecords(now = Date.now()) {
        const guardMs = this.getRecentRecordGuardMs();
        for (const [recordId, timestamp] of this.recentlyPublishedRecords.entries()) {
          if (now - timestamp >= guardMs) {
            this.recentlyPublishedRecords.delete(recordId);
          }
        }
      }
      markRecordRecentlyPublished(recordId, now = Date.now()) {
        if (!recordId) return;
        this.recentlyPublishedRecords.set(recordId, now);
      }
      isRecordRecentlyPublished(recordId, now = Date.now()) {
        this.pruneRecentlyPublishedRecords(now);
        if (!recordId) return false;
        return this.recentlyPublishedRecords.has(recordId);
      }
      clearRecentlyPublishedRecord(recordId) {
        if (!recordId) return false;
        const deleted = this.recentlyPublishedRecords.delete(recordId);
        if (deleted) {
          this.log("info", `\u5DF2\u89E3\u9664\u300A${recordId}\u300B\u7684\u6700\u8FD1\u53D1\u5E03\u4FDD\u62A4\uFF0C\u5141\u8BB8\u91CD\u65B0\u53D1\u5E03`);
        }
        return deleted;
      }
      enqueuePublishRecords(records = [], options = {}) {
        let queued = 0;
        for (const record of records) {
          if (!record || !record.recordId) continue;
          const authorizedRecord = this.filterAutoPublishRecord(record);
          if (!authorizedRecord || !this.isRecordDue(authorizedRecord, options)) continue;
          if (this.processingRecordIds.has(record.recordId)) continue;
          const hadRecord = this.pendingPublishRecords.has(record.recordId);
          this.pendingPublishRecords.set(record.recordId, { ...authorizedRecord, _publishOptions: { ...options } });
          if (!hadRecord) queued += 1;
        }
        return queued;
      }
      takeQueuedPublishRecords() {
        const records = Array.from(this.pendingPublishRecords.values());
        this.pendingPublishRecords.clear();
        return records;
      }
      async syncAccountMappingsForRecords(records = []) {
        if (!this.requiresYixiaoerLogin(records)) return;
        const accounts = await publisher.getAccountList();
        let configChanged = false;
        const cacheResult = updateYixiaoerAccountCache(this.config, accounts, publisher.collectAccountAliases);
        configChanged = configChanged || cacheResult.changed;
        const desiredNames = buildDesiredAccountNamesFromRecords(records);
        const mappingResult = autoMapAccountMappings(this.config, desiredNames, accounts, publisher.collectAccountAliases);
        configChanged = configChanged || mappingResult.changed;
        if (configChanged) {
          saveConfig(this.config);
        }
      }
      async processSingleRecord(record, options = {}) {
        if (options.revalidate) {
          record = await this.refreshRecordForPublish(record, options);
          if (!record) return { published: 0, failed: 0, deferred: 1 };
        }
        const authorizedRecord = this.filterAutoPublishRecord(record);
        if (!authorizedRecord) return { published: 0, failed: 0 };
        record = authorizedRecord;
        this.setProgress({
          active: true,
          stage: "preparing",
          title: record.title,
          recordId: record.recordId,
          platform: "",
          account: "",
          detail: `\u6B63\u5728\u51C6\u5907\u8BB0\u5F55\u300A${record.title}\u300B`
        });
        this.log("info", `\u{1F4DD} \u5904\u7406: "${record.title}"`);
        const pendingPlatforms = [];
        if (record.xiaohongshuAccount && this.isPlatformPending(record.xiaohongshuStatus)) {
          pendingPlatforms.push("\u5C0F\u7EA2\u4E66");
        }
        if (record.douyinAccount && this.isPlatformPending(record.douyinStatus)) {
          pendingPlatforms.push("\u6296\u97F3");
        }
        try {
          await this.prepareRecordPermit(record.recordId, "xiaohongshu");
        } catch (error) {
          this.log("warn", `\u23F8 \u53D1\u5E03\u524D\u7F6E\u6761\u4EF6\u672A\u5177\u5907\uFF1A${error.message}`);
          return { published: 0, failed: 0, deferred: 1 };
        }
        const scope = this.getPublishScope(record, "xiaohongshu");
        const attemptState = this.publishAttempts.read(scope);
        if (!attemptState.currentPermitId || attemptState.frozen) {
          this.log("warn", `\u23F8 \u300A${record.title}\u300B\u7F3A\u5C11\u5DF2\u6279\u51C6\u53D1\u5E03\u8F6E\u6B21\u6216\u4E8B\u5B9E\u5DF2\u51BB\u7ED3\uFF0C\u672C\u8F6E\u4E0D\u53D1\u9001`);
          return { published: 0, failed: 0, deferred: 1 };
        }
        const activePermit = attemptState.permits[attemptState.currentPermitId];
        if (activePermit.attemptId) {
          await this.syncAttemptResult(scope, activePermit.attemptId);
          return { published: 0, failed: 0, deferred: 1 };
        }
        const tmpDir = getRecordTempDir(record.recordId);
        try {
          this.setProgress({
            active: true,
            stage: "downloading",
            title: record.title,
            recordId: record.recordId,
            detail: `\u6B63\u5728\u4E0B\u8F7D\u300A${record.title}\u300B\u7684\u7D20\u6750`
          });
          const attachmentPaths = await this.feishu.downloadAllAttachments(record.attachments, tmpDir);
          if (record.contentType === "\u89C6\u9891") {
            record.videoPath = this.findVideoPath(attachmentPaths);
            record.imagePaths = [];
            if (!record.videoPath) {
              throw new Error("\u89C6\u9891\u5185\u5BB9\u672A\u627E\u5230\u53EF\u53D1\u5E03\u7684\u89C6\u9891\u7D20\u6750");
            }
          } else {
            record.imagePaths = attachmentPaths;
          }
          if (record.contentType === "\u89C6\u9891" && record.videoCover.length > 0) {
            this.setProgress({
              active: true,
              stage: "downloading-cover",
              title: record.title,
              recordId: record.recordId,
              detail: `\u6B63\u5728\u4E0B\u8F7D\u300A${record.title}\u300B\u7684\u89C6\u9891\u5C01\u9762`
            });
            const coverDir = path.join(tmpDir, "cover");
            if (!fs.existsSync(coverDir)) fs.mkdirSync(coverDir, { recursive: true });
            const coverPaths = await this.feishu.downloadAllAttachments(record.videoCover, coverDir);
            record.coverPath = coverPaths[0];
          }
          const latest = options.revalidate ? await this.refreshRecordForPublish(record, options) : record;
          const reauthorizedRecord = this.filterAutoPublishRecord(latest);
          if (!reauthorizedRecord) {
            this.log("warn", `\u23F8 \u4E0B\u8F7D\u5B8C\u6210\u540E\u6392\u671F\u3001\u72B6\u6001\u6216\u8D26\u53F7\u5DF2\u53D8\u5316\uFF0C\u6682\u7F13\u300A${record.title}\u300B`);
            return { published: 0, failed: 0, ...options.revalidate ? { deferred: 1 } : {} };
          }
          if (this.shouldAbortQueuedWork(options.generation)) return { published: 0, failed: 0, deferred: 1 };
          record = {
            ...record,
            publishTime: reauthorizedRecord.publishTime,
            xiaohongshuAccount: reauthorizedRecord.xiaohongshuAccount,
            xiaohongshuStatus: reauthorizedRecord.xiaohongshuStatus,
            douyinAccount: reauthorizedRecord.douyinAccount,
            douyinStatus: reauthorizedRecord.douyinStatus
          };
          const publishConfig = {
            yixiaoer: this.config.yixiaoer,
            bitbrowser: this.config.bitbrowser || {},
            defaultMusic: this.config.defaultMusic || null,
            rules: this.config.rules || {},
            yixiaoerAccountCache: this.config.yixiaoerAccountCache || {}
          };
          this.setProgress({
            active: true,
            stage: "publishing",
            title: record.title,
            recordId: record.recordId,
            detail: `\u6B63\u5728\u6309\u5DF2\u914D\u7F6E\u6E20\u9053\u63D0\u4EA4\u300A${record.title}\u300B`
          });
          const results = await publisher.publishRecord(record, publishConfig, this.config.accountMapping, {
            publishContext: { preparePermit: (id, key) => this.prepareRecordPermit(id, key), store: this.publishAttempts, scopeFor: (item, key) => this.getPublishScope(item, key), getLatest: (id, key) => this.loadCurrentPendingRecord(id, key), resolveAccountId: (key, name) => publisher.resolveAccountIdFromMapping(this.config.accountMapping, this.config.yixiaoerAccountCache, key, name) },
            beforeSubmit: async (platform, account) => {
              let current;
              try {
                current = await this.refreshRecordForPublish(record, options);
              } catch (error) {
                throw Object.assign(new Error(`\u53D1\u5E03\u524D\u8BFB\u53D6\u5931\u8D25\uFF0C\u5DF2\u6682\u7F13: ${error.message}`), { publishDeferred: true });
              }
              const key = platform === "\u5C0F\u7EA2\u4E66" ? "xiaohongshu" : "douyin";
              if (!current || this.shouldAbortQueuedWork(options.generation) || current[`${key}Account`] !== account || !this.isPlatformPending(current[`${key}Status`])) {
                throw Object.assign(new Error("\u6392\u671F\u3001\u72B6\u6001\u3001\u8D26\u53F7\u6216\u505C\u6B62\u6761\u4EF6\u5DF2\u53D8\u5316\uFF0C\u672C\u6B21\u6682\u7F13\u53D1\u5E03"), { publishDeferred: true });
              }
            },
            onProgress: (progress) => this.setProgress({ active: true, ...progress })
          });
          let published = 0;
          let submitted = 0;
          let deferred = 0;
          for (const result of results) {
            if (result.attemptId) {
              await this.syncAttemptResult(result.scope, result.attemptId);
              const saved = this.publishAttempts.read(result.scope).attempts[result.attemptId];
              if (saved.state === "published") published += 1;
              else if (saved.state === "accepted") submitted += 1;
              else deferred += 1;
            } else {
              deferred += 1;
              this.log("warn", `\u23F8 ${result.platform}\u672C\u8F6E\u672A\u53D1\u9001\uFF1A${result.error || "\u7F3A\u5C11\u65B0\u8F6E\u8BB8\u53EF"}`);
            }
          }
          return { published, failed: 0, submitted, deferred };
        } catch (e) {
          this.setProgress({
            active: true,
            stage: "failed",
            title: record.title,
            recordId: record.recordId,
            detail: `\u300A${record.title}\u300B\u5904\u7406\u5931\u8D25: ${e.message}`
          });
          this.log("error", `  \u274C "${record.title}" \u5904\u7406\u5931\u8D25: ${e.message}`);
          return { published: 0, failed: 1 };
        } finally {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch (_) {
          }
        }
      }
      async prepareRecordPermit(recordId, platform = "xiaohongshu") {
        const record = await this.loadCurrentPendingRecord(recordId, platform);
        if (!record) throw new Error("\u8BB0\u5F55\u4E0D\u5B58\u5728\uFF0C\u4E0D\u80FD\u5EFA\u7ACB\u53D1\u5E03\u8BB8\u53EF");
        const scope = this.getPublishScope(record, platform);
        const label = platform === "xiaohongshu" ? "\u5C0F\u7EA2\u4E66" : "\u6296\u97F3";
        return this.publishAttempts.observeRecord(scope, { status: record[`${platform}Status`], modifiedTime: record.serverModifiedTime ?? record.modifiedTime ?? null }, {
          legacyPublished: publisher.isAlreadyPublished(recordId, label) || publisher.getHistoryAccounts(recordId, label).length > 0
        });
      }
      getPublishScope(record, platform = "xiaohongshu") {
        const { appToken, tableId } = this.feishu._resolveTable(platform);
        return { baseToken: appToken, tableId, recordId: record.recordId, platform };
      }
      async createPublishRound(recordId, intentId, platform = "xiaohongshu") {
        if (platform !== "xiaohongshu" && platform !== "\u5C0F\u7EA2\u4E66") throw new Error("\u65B0\u53D1\u5E03\u8F6E\u6B21\u5F53\u524D\u4EC5\u652F\u6301\u5C0F\u7EA2\u4E66");
        const stored = this.publishAttempts.read(this.getPublishScope({ recordId }, "xiaohongshu"));
        const replay = Object.values(stored.permits).find((permit) => permit.source === "manual" && permit.intentId === intentId);
        if (replay) return replay;
        const record = await this.loadCurrentPendingRecord(recordId, "xiaohongshu");
        if (!record || record.xiaohongshuStatus !== "\u5F85\u53D1\u5E03" || !record.xiaohongshuAccount) throw new Error("\u8BF7\u5148\u4EBA\u5DE5\u8BBE\u7F6E\u5C0F\u7EA2\u4E66\u8D26\u53F7\u548C\u5F85\u53D1\u5E03\u610F\u56FE");
        if (record.xiaohongshuPublishChannel === "\u6BD4\u7279\u6D4F\u89C8\u5668") throw new Error("\u6BD4\u7279\u6D4F\u89C8\u5668\u6E20\u9053\u5DF2\u505C\u7528\uFF0C\u8BF7\u4EBA\u5DE5\u9009\u62E9\u8681\u5C0F\u4E8C");
        const history = publisher.getHistoryAccounts(recordId, "\u5C0F\u7EA2\u4E66");
        if (history.length && !history.includes(record.xiaohongshuAccount.trim())) throw new Error("\u7981\u6B62\u8DE8\u5386\u53F2\u8D26\u53F7\u521B\u5EFA\u91CD\u53D1\u8F6E\u6B21");
        const scope = this.getPublishScope(record);
        const state = this.publishAttempts.read(scope);
        if ((publisher.isAlreadyPublished(recordId, "\u5C0F\u7EA2\u4E66") || history.length) && !Object.keys(state.attempts).length) throw new Error("\u65E7\u8D26\u672C\u5DF2\u6709\u53D1\u5E03\u4FDD\u62A4\uFF0C\u9700\u5148\u5BA1\u8BA1\u65E7\u4E8B\u5B9E\uFF0C\u4E0D\u80FD\u81EA\u52A8\u89E3\u9664");
        if (Object.values(state.attempts).some((a) => a.state === "published" && a.snapshot.accountName !== record.xiaohongshuAccount)) throw new Error("\u65E7\u8F6E\u5DF2\u786E\u8BA4\u53D1\u5E03\u5230\u5176\u4ED6\u8D26\u53F7\uFF0C\u7981\u6B62\u8DE8\u8D26\u53F7\u91CD\u53D1");
        if (state.frozen || Object.values(state.attempts).some((a) => !["published", "failed_confirmed"].includes(a.state))) throw new Error("\u65E7\u8F6E\u6216\u4E8B\u5B9E\u5199\u5165\u5C1A\u672A\u6838\u5B9E\uFF0C\u7981\u6B62\u521B\u5EFA\u65B0\u8F6E");
        if (!Number.isFinite(this.getPublishTimeMs(record))) throw new Error("\u8BF7\u5148\u8BBE\u7F6E\u6709\u6548\u53D1\u5E03\u65F6\u95F4");
        return this.publishAttempts.issuePermit(scope, { source: "manual", intentId });
      }
      async syncAttemptResult(scope, attemptId, { prefetchedRecord, generation } = {}) {
        const platform = scope.platform === "xiaohongshu" ? "\u5C0F\u7EA2\u4E66" : "\u6296\u97F3";
        const isCurrent = () => generation === void 0 || this.running && generation === this.workGeneration;
        try {
          if (!isCurrent()) return;
          const state = this.publishAttempts.read(scope);
          const attempt = state.attempts[attemptId];
          if (!attempt || state.frozen || state.currentPermitId !== attempt.permitId) return;
          if (attempt.sync?.state === "record_deleted") return;
          if (attempt.sync?.state === "failed" && attempt.sync.error === "\u8BB0\u5F55\u5DF2\u5220\u9664\uFF0C\u53D1\u5E03\u4E8B\u5B9E\u4ECD\u4FDD\u7559\u672C\u673A") {
            this.publishAttempts.recordRemoteDeletion(scope, attemptId);
            return;
          }
          const target = { accepted: "\u53D1\u5E03\u4E2D", published: "\u5DF2\u53D1\u5E03", failed_confirmed: "\u53D1\u5E03\u5931\u8D25" }[attempt.state];
          if (!target || attempt.sync?.state === "synced" && attempt.sync.expectedStatus === target) return;
          const latest = prefetchedRecord === void 0 ? await this.loadCurrentPendingRecord(scope.recordId, scope.platform) : prefetchedRecord;
          if (!isCurrent()) return;
          if (!latest) {
            this.publishAttempts.recordRemoteDeletion(scope, attemptId);
            return;
          }
          const accountName = latest[`${scope.platform}Account`];
          const snapshot = {
            status: latest[`${scope.platform}Status`],
            accountName,
            accountId: publisher.resolveAccountIdFromMapping(this.config.accountMapping, this.config.yixiaoerAccountCache, scope.platform, accountName),
            contentHash: publisher.computeContentHash(latest),
            publishTimeMs: this.getPublishTimeMs(latest),
            observedVersion: latest.serverModifiedTime ?? latest.modifiedTime ?? null
          };
          const expected = attempt.snapshot;
          const observedStatus = attempt.sync.expectedStatus ?? expected.status;
          const observedVersion = attempt.sync.expectedVersion ?? expected.observedVersion;
          const samePayload = snapshot.accountName === expected.accountName && snapshot.accountId === expected.accountId && snapshot.contentHash === expected.contentHash && snapshot.publishTimeMs === expected.publishTimeMs;
          if (samePayload && snapshot.status === target && this.publishAttempts.getProjection(scope, attemptId).current) {
            const floor = Number.isSafeInteger(observedVersion) ? observedVersion : expected.observedVersion;
            if (Number.isSafeInteger(floor) && Number.isSafeInteger(snapshot.observedVersion) && (observedStatus === target ? snapshot.observedVersion >= floor : snapshot.observedVersion > floor)) {
              if (!isCurrent()) return;
              this.publishAttempts.recordStatusObservation(scope, attemptId, snapshot);
              return;
            }
            this.log("warn", "\u76EE\u6807\u72B6\u6001\u56DE\u8BFB\u6CA1\u6709\u53EF\u9760\u524D\u8FDB\u6807\u8BB0\uFF0C\u65E7\u56DE\u6267\u4EC5\u4FDD\u7559\u672C\u673A");
            return;
          }
          if (snapshot.accountName !== expected.accountName || snapshot.accountId !== expected.accountId || snapshot.contentHash !== expected.contentHash || snapshot.publishTimeMs !== expected.publishTimeMs || snapshot.status !== observedStatus || snapshot.observedVersion !== observedVersion) {
            this.log("warn", "\u539F\u8BB0\u5F55\u72B6\u6001\u6216\u7248\u672C\u5DF2\u53D8\u5316\uFF0C\u65E7\u56DE\u6267\u4EC5\u4FDD\u7559\u672C\u673A");
            return;
          }
          if (!this.publishAttempts.getProjection(scope, attemptId).current) return;
          if (!isCurrent()) return;
          if (snapshot.status !== target) await this.feishu.writePublishStatusOnce(scope.recordId, platform, target);
          if (!isCurrent()) return;
          const readback = await this.loadCurrentPendingRecord(scope.recordId, scope.platform);
          if (!isCurrent()) return;
          if (!readback || readback[`${scope.platform}Status`] !== target) throw new Error("\u72B6\u6001\u56DE\u5199\u540E\u672A\u8BFB\u5230\u76EE\u6807\u503C\uFF0C\u7B49\u5F85\u4E0B\u6B21\u6838\u9A8C");
          this.publishAttempts.recordStatusObservation(scope, attemptId, {
            status: target,
            accountName: readback[`${scope.platform}Account`],
            accountId: publisher.resolveAccountIdFromMapping(this.config.accountMapping, this.config.yixiaoerAccountCache, scope.platform, readback[`${scope.platform}Account`]),
            contentHash: publisher.computeContentHash(readback),
            publishTimeMs: this.getPublishTimeMs(readback),
            observedVersion: readback.serverModifiedTime ?? readback.modifiedTime ?? null
          });
        } catch (error) {
          if (!isCurrent()) return;
          this.log("warn", `\u72B6\u6001\u540C\u6B65\u672A\u5B8C\u6210\uFF0C\u53D1\u5E03\u4E8B\u5B9E\u4ECD\u4FDD\u7559\u672C\u673A\uFF1A${error.message}`);
          try {
            this.publishAttempts.recordSync(scope, attemptId, { success: false, error: error.message });
          } catch (storageError) {
            this.log("error", `\u540C\u6B65\u4E8B\u5B9E\u4FDD\u5B58\u5931\u8D25\uFF0C\u5DF2\u51BB\u7ED3\uFF1A${storageError.message}`);
          }
        }
      }
      async reconcileCloudPublishing(generation = this.workGeneration) {
        const isCurrent = () => this.running && generation === this.workGeneration;
        const states = this.publishAttempts.list();
        for (const state of states) {
          if (!isCurrent()) return;
          if (state.frozen || !this.activePlatforms.includes(state.scope.platform)) continue;
          for (const attempt of Object.values(state.attempts)) {
            if (attempt.sync?.state === "failed" && attempt.sync.error === "\u8BB0\u5F55\u5DF2\u5220\u9664\uFF0C\u53D1\u5E03\u4E8B\u5B9E\u4ECD\u4FDD\u7559\u672C\u673A") {
              await this.syncAttemptResult(state.scope, attempt.attemptId, { generation });
            }
          }
        }
        for (const state of states) {
          if (!isCurrent()) return;
          if (state.frozen || !this.activePlatforms.includes(state.scope.platform)) continue;
          for (const attempt of Object.values(state.attempts)) {
            if (!isCurrent()) return;
            if (attempt.taskId && ["accepted", "unknown", "submitting"].includes(attempt.state)) {
              try {
                const status = await publisher.getTaskSetStatus(attempt.taskId);
                if (!isCurrent()) return;
                const outcome = publisher.classifyTaskStatus(status);
                if (outcome === "published" || outcome === "failed_confirmed") {
                  this.publishAttempts.recordFinalOutcome(state.scope, attempt.attemptId, { taskId: attempt.taskId, outcome });
                } else if (outcome === "unknown") this.publishAttempts.recordUnknown(state.scope, attempt.attemptId, "\u4EFB\u52A1\u672A\u627E\u5230\u6216\u72B6\u6001\u5C1A\u4E0D\u80FD\u786E\u8BA4");
              } catch (error) {
                this.log("warn", `\u672C\u8F6E\u7CBE\u786E\u4EFB\u52A1\u6838\u9A8C\u5931\u8D25\uFF0C\u7EE7\u7EED\u51BB\u7ED3\uFF1A${error.message}`);
              }
            }
          }
        }
        if (!isCurrent()) return;
        const candidates = [];
        const idsByPlatform = /* @__PURE__ */ new Map();
        for (const state of this.publishAttempts.list()) {
          if (state.frozen || !this.activePlatforms.includes(state.scope.platform)) continue;
          for (const attempt of Object.values(state.attempts)) {
            if (state.currentPermitId !== attempt.permitId) continue;
            const target = { accepted: "\u53D1\u5E03\u4E2D", published: "\u5DF2\u53D1\u5E03", failed_confirmed: "\u53D1\u5E03\u5931\u8D25" }[attempt.state];
            if (!target || attempt.sync?.state === "record_deleted" || attempt.sync?.state === "synced" && attempt.sync.expectedStatus === target) continue;
            candidates.push({ scope: state.scope, attemptId: attempt.attemptId, target });
            if (!idsByPlatform.has(state.scope.platform)) idsByPlatform.set(state.scope.platform, /* @__PURE__ */ new Set());
            idsByPlatform.get(state.scope.platform).add(state.scope.recordId);
          }
        }
        const readbacks = /* @__PURE__ */ new Map();
        const unavailable = /* @__PURE__ */ new Set();
        for (const [platform, recordIds] of idsByPlatform) {
          if (!isCurrent()) return;
          try {
            const { records, absent } = await this.feishu.getRecordsByIds([...recordIds], platform);
            if (!isCurrent()) return;
            for (const raw of records) readbacks.set(`${platform}:${raw.record_id}`, this.feishu.parseRecord(raw));
            for (const recordId of absent) readbacks.set(`${platform}:${recordId}`, null);
          } catch (error) {
            unavailable.add(platform);
            this.log("warn", `\u6279\u91CF\u72B6\u6001\u56DE\u8BFB\u5931\u8D25\uFF0C\u53D1\u5E03\u4E8B\u5B9E\u4ECD\u4FDD\u7559\u672C\u673A\uFF1A${error.message}`);
          }
        }
        for (const { scope, attemptId, target } of candidates) {
          if (!isCurrent()) return;
          if (unavailable.has(scope.platform)) continue;
          const key = `${scope.platform}:${scope.recordId}`;
          const latest = readbacks.get(key);
          const prefetchedRecord = readbacks.has(key) && (!latest || latest[`${scope.platform}Status`] === target) ? latest : void 0;
          await this.syncAttemptResult(scope, attemptId, { prefetchedRecord, generation });
        }
      }
      async publishRecords(records, reason = "auto", options = {}) {
        this.ensureFeishuConfigured();
        options = {
          ...options,
          generation: options.generation ?? this.workGeneration,
          allowUnscheduled: false,
          allowFuturePublish: false,
          revalidate: true
        };
        if (options.generation !== this.workGeneration || reason !== "manual" && !this.running || this.publishing && this.activePublishGeneration !== options.generation) {
          return { published: 0, failed: 0, skipped: true };
        }
        if (!this.publishing) this.stopRequested = false;
        const queued = this.enqueuePublishRecords(records, options);
        if (this.publishing) {
          if (queued > 0) {
            this.log("info", `\u{1F5C2} \u5F53\u524D\u5DF2\u6709\u53D1\u5E03\u4EFB\u52A1\uFF0C\u5DF2\u8FFD\u52A0 ${queued} \u6761\u8BB0\u5F55\u5230\u961F\u5217`);
          }
          return { published: 0, failed: 0, queued, inProgress: true };
        }
        this.publishing = true;
        this.activePublishReason = reason;
        this.activePublishGeneration = options.generation;
        this.setProgress({
          active: true,
          stage: reason === "manual" ? "manual-checking" : "checking",
          title: "",
          recordId: "",
          platform: "",
          account: "",
          detail: reason === "manual" ? "\u6B63\u5728\u5904\u7406\u624B\u52A8\u53D1\u5E03\u8BB0\u5F55" : "\u6B63\u5728\u6267\u884C\u5230\u70B9\u53D1\u5E03\u4EFB\u52A1"
        });
        this.log("info", reason === "manual" ? "\u{1F680} \u5F00\u59CB\u6267\u884C\u624B\u52A8\u53D1\u5E03..." : "\u{1F680} \u5F00\u59CB\u6267\u884C\u5230\u70B9\u53D1\u5E03\u4EFB\u52A1...");
        try {
          if (this.pendingPublishRecords.size === 0) {
            this.setProgress({
              active: false,
              stage: "idle",
              title: "",
              recordId: "",
              platform: "",
              account: "",
              detail: "\u5F53\u524D\u6CA1\u6709\u9700\u8981\u53D1\u5E03\u7684\u8BB0\u5F55"
            });
            this.log("info", reason === "manual" ? "\u{1F4ED} \u6CA1\u6709\u53EF\u624B\u52A8\u53D1\u5E03\u7684\u8BB0\u5F55" : "\u{1F4ED} \u5F53\u524D\u6CA1\u6709\u9700\u8981\u6267\u884C\u7684\u5B9A\u65F6\u4EFB\u52A1");
            return { published: 0, failed: 0 };
          }
          let publishedCount = 0;
          let failedCount = 0;
          let submittedCount = 0;
          let deferredCount = 0;
          while (this.pendingPublishRecords.size > 0) {
            if (this.shouldAbortQueuedWork(options.generation)) {
              this.pendingPublishRecords.clear();
              this.log("info", "\u{1F6D1} \u670D\u52A1\u5DF2\u505C\u6B62\uFF0C\u5269\u4F59\u6392\u961F\u4EFB\u52A1\u4E0D\u518D\u7EE7\u7EED\u5904\u7406");
              break;
            }
            let toPublish = this.takeQueuedPublishRecords().map((record) => this.filterAutoPublishRecord(record)).filter(Boolean);
            if (toPublish.length === 0) continue;
            this.log("info", `\u{1F4CB} \u627E\u5230 ${toPublish.length} \u6761\u5F85\u5904\u7406\u8BB0\u5F55`);
            toPublish = toPublish.map((record) => this.filterAutoPublishRecord(record)).filter(Boolean);
            if (toPublish.length === 0) continue;
            if (this.requiresYixiaoerLogin(toPublish)) {
              await publisher.ensureLogin(this.config.yixiaoer);
              await this.syncAccountMappingsForRecords(toPublish);
            }
            const batchResults = await mapWithConcurrency(
              toPublish,
              this.getPublishConcurrency(),
              async (record) => {
                if (this.shouldAbortQueuedWork(options.generation)) {
                  return { published: 0, failed: 0 };
                }
                this.processingRecordIds.add(record.recordId);
                try {
                  return await this.processSingleRecord(record, record._publishOptions);
                } finally {
                  this.processingRecordIds.delete(record.recordId);
                }
              }
            );
            for (const item of batchResults) {
              publishedCount += item?.published || 0;
              failedCount += item?.failed || 0;
              submittedCount += item?.submitted || 0;
              deferredCount += item?.deferred || 0;
            }
            await new Promise((resolve) => setTimeout(resolve, 3e3));
          }
          this.setProgress({
            active: false,
            stage: "idle",
            title: "",
            recordId: "",
            platform: "",
            account: "",
            detail: submittedCount > 0 ? `\u672C\u8F6E\u53D1\u5E03\u5B8C\u6210: \u6210\u529F ${publishedCount}, \u63D0\u4EA4\u4E2D ${submittedCount}, \u5931\u8D25 ${failedCount}` : `\u672C\u8F6E\u53D1\u5E03\u5B8C\u6210: \u6210\u529F ${publishedCount}, \u5931\u8D25 ${failedCount}${deferredCount > 0 ? `, \u6682\u7F13 ${deferredCount}` : ""}`
          });
          this.log(
            "info",
            submittedCount > 0 ? `\u{1F4CA} \u672C\u8F6E\u5B8C\u6210: \u6210\u529F ${publishedCount}, \u63D0\u4EA4\u4E2D ${submittedCount}, \u5931\u8D25 ${failedCount}` : `\u{1F4CA} \u672C\u8F6E\u5B8C\u6210: \u6210\u529F ${publishedCount}, \u5931\u8D25 ${failedCount}${deferredCount > 0 ? `, \u6682\u7F13 ${deferredCount}` : ""}`
          );
          return {
            published: publishedCount,
            failed: failedCount,
            ...submittedCount > 0 ? { submitted: submittedCount } : {},
            ...deferredCount > 0 ? { deferred: deferredCount } : {}
          };
        } catch (e) {
          this.setProgress({
            active: false,
            stage: "failed",
            title: "",
            recordId: "",
            platform: "",
            account: "",
            detail: `\u68C0\u67E5\u5931\u8D25: ${e.message}`
          });
          this.log("error", `\u274C \u68C0\u67E5\u5931\u8D25: ${e.message}`);
          return { published: 0, failed: 0, error: e.message };
        } finally {
          this.publishing = false;
          this.activePublishReason = null;
          this.activePublishGeneration = null;
        }
      }
      async checkAndPublish() {
        this.ensureFeishuConfigured();
        if (!this.running) {
          return { scheduled: 0, skipped: true };
        }
        const generation = this.workGeneration;
        if (this.scanGeneration === generation) return { scheduled: 0, skipped: true };
        this.scanGeneration = generation;
        try {
          await this.reconcileCloudPublishing(generation);
        } catch (e) {
          this.log("warn", `\u26A0\uFE0F \u4E91\u53D1\u5E03\u72B6\u6001\u8865\u67E5\u5931\u8D25: ${e.message}`);
        }
        if (!this.running || generation !== this.workGeneration) {
          if (this.scanGeneration === generation) this.scanGeneration = null;
          return { scheduled: 0, skipped: true };
        }
        this.setProgress({
          active: true,
          stage: "scanning",
          title: "",
          recordId: "",
          platform: "",
          account: "",
          detail: "\u6B63\u5728\u626B\u63CF\u98DE\u4E66\u5B9A\u65F6\u53D1\u5E03\u8BB0\u5F55"
        });
        this.log("info", "\u{1F50D} \u5F00\u59CB\u626B\u63CF\u98DE\u4E66\u8868\u683C\uFF0C\u8865\u5EFA\u7CBE\u51C6\u53D1\u5E03\u65F6\u95F4\u4EFB\u52A1...");
        try {
          const records = await this.feishu.getPendingRecords(Date.now() + SCHEDULE_WINDOW_MS);
          if (!this.running || generation !== this.workGeneration) return { scheduled: 0, skipped: true };
          const parsed = records.map((r) => this.feishu.parseRecord(r));
          if (this.config.aiWriting?.enabled) {
            try {
              const aiRecords = await this.feishu.getPendingRecords();
              if (!this.running || generation !== this.workGeneration) return { scheduled: 0, skipped: true };
              await this.runAiWriting(aiRecords.map((r) => this.feishu.parseRecord(r)));
            } catch (e) {
              this.log("warn", `\u26A0\uFE0F AI \u5199\u4F5C\u626B\u63CF\u5F02\u5E38\uFF0C\u8DF3\u8FC7\u672C\u8F6E\u751F\u6210\uFF1A${e.message}`);
            }
          } else if (this.config.aiWriting?.apiKey) {
            this.log("info", "\u2139\uFE0F AI \u5199\u4F5C\u5DF2\u914D\u7F6E\u4F46\u672A\u542F\u7528\uFF0C\u5982\u9700\u5F00\u542F\u8BF7\u5230\u8BBE\u7F6E\u9875\u52FE\u9009\u300C\u542F\u7528 AI \u5199\u4F5C\u300D\u5E76\u4FDD\u5B58");
          }
          if (!this.running || generation !== this.workGeneration) return { scheduled: 0, skipped: true };
          const now = new Date(Date.now());
          const currentKeys = new Set(parsed.filter((record) => this.recordHasPublishablePlatform(record)).filter((record) => Number.isFinite(this.getPublishTimeMs(record)) && this.getPublishTimeMs(record) <= now.getTime() + SCHEDULE_WINDOW_MS).map((record) => this.getScheduledTaskKey(record.recordId, record.publishTime)));
          for (const [key, task] of this.scheduledTasks) {
            if (!currentKeys.has(key)) {
              clearTimeout(task.timer);
              this.scheduledTasks.delete(key);
            }
          }
          let scheduledCount = 0;
          let dueNow = [];
          for (const parsedRecord of parsed) {
            const record = this.filterAutoPublishRecord(parsedRecord);
            if (!record) continue;
            if (!this.recordHasPendingPlatform(record)) continue;
            if (!this.recordHasContent(record)) {
              this.log("warn", `\u26A0\uFE0F \u8DF3\u8FC7\u300A${record.title || record.recordId}\u300B\uFF1A\u6807\u9898\u6216\u7D20\u6750\u4E3A\u7A7A`);
              continue;
            }
            const time = this.getPublishTimeMs(record);
            if (!Number.isFinite(time) || time > now.getTime() + SCHEDULE_WINDOW_MS) continue;
            const publishTime = new Date(time);
            const taskKey = this.getScheduledTaskKey(record.recordId, publishTime);
            if (this.scheduledTasks.has(taskKey)) continue;
            if (publishTime <= now) {
              dueNow.push(record);
              continue;
            }
            if (this.scheduleRecordTask(record, publishTime)) scheduledCount++;
          }
          this.log("info", `\u{1F5D3} \u672C\u8F6E\u626B\u63CF\u65B0\u589E ${scheduledCount} \u4E2A\u7CBE\u51C6\u53D1\u5E03\u4EFB\u52A1`);
          let publishResult = { published: 0, failed: 0 };
          if (dueNow.length > 0) {
            this.log("info", `\u23F0 \u53D1\u73B0 ${dueNow.length} \u6761\u5DF2\u5230\u53D1\u5E03\u65F6\u95F4\u4F46\u672A\u5EFA\u4EFB\u52A1\u7684\u8BB0\u5F55\uFF0C\u7ACB\u5373\u8865\u53D1`);
            publishResult = await this.publishRecords(dueNow, "scheduled", { generation });
          } else {
            this.setProgress({
              active: false,
              stage: "idle",
              title: "",
              recordId: "",
              platform: "",
              account: "",
              detail: scheduledCount > 0 ? `\u5DF2\u65B0\u589E ${scheduledCount} \u4E2A\u7CBE\u51C6\u4EFB\u52A1` : "\u5F53\u524D\u65E0\u9700\u8865\u5EFA\u65B0\u7684\u53D1\u5E03\u65F6\u95F4\u4EFB\u52A1"
            });
          }
          return { scheduled: scheduledCount, ...publishResult };
        } catch (e) {
          if (!this.running || generation !== this.workGeneration) return { scheduled: 0, skipped: true };
          this.setProgress({
            active: false,
            stage: "failed",
            title: "",
            recordId: "",
            platform: "",
            account: "",
            detail: `\u626B\u63CF\u5931\u8D25: ${e.message}`
          });
          this.log("error", `\u274C \u626B\u63CF\u5931\u8D25: ${e.message}`);
          return { scheduled: 0, failed: 0, error: e.message };
        } finally {
          if (this.scanGeneration === generation) this.scanGeneration = null;
        }
      }
      scheduleRecordTask(record, publishTime) {
        const time = this.getPublishTimeMs({ publishTime });
        const delay = time - Date.now();
        if (!this.running || !Number.isFinite(time) || delay > SCHEDULE_WINDOW_MS) return false;
        const taskKey = this.getScheduledTaskKey(record.recordId, publishTime);
        if (this.scheduledTasks.has(taskKey)) return false;
        for (const [key, task] of this.scheduledTasks) {
          if (task.recordId === record.recordId) {
            clearTimeout(task.timer);
            this.scheduledTasks.delete(key);
          }
        }
        const generation = this.workGeneration;
        const timer = setTimeout(async () => {
          if (!this.running || generation !== this.workGeneration) return;
          this.scheduledTasks.delete(taskKey);
          try {
            const latestRecord = this.filterAutoPublishRecord(await this.loadCurrentPendingRecord(record.recordId, record.platform));
            if (!this.running || generation !== this.workGeneration || !latestRecord) return;
            const latestTime = this.getPublishTimeMs(latestRecord);
            if (!Number.isFinite(latestTime)) return;
            if (latestTime > Date.now()) {
              this.scheduleRecordTask(latestRecord, new Date(latestTime));
              return;
            }
            await this.publishRecords([latestRecord], "scheduled", { generation });
          } catch (error) {
            this.log("error", `\u274C \u7CBE\u51C6\u4EFB\u52A1\u6267\u884C\u5931\u8D25\uFF1A${record.title} - ${error.message}`);
          }
        }, Math.max(0, delay));
        this.scheduledTasks.set(taskKey, { recordId: record.recordId, title: record.title, publishTime: time, timer });
        this.log("info", `\u{1F5D3} \u5DF2\u521B\u5EFA\u7CBE\u51C6\u4EFB\u52A1\uFF1A${record.title} -> ${publishTime.toLocaleString("zh-CN")}`);
        return true;
      }
      getScheduledTasks() {
        const now = Date.now();
        return Array.from(this.scheduledTasks.values()).map((task) => ({
          recordId: task.recordId,
          title: task.title,
          publishTime: task.publishTime,
          remainingMs: task.publishTime - now
        })).sort((a, b) => a.publishTime - b.publishTime);
      }
      async manualPublishNow() {
        if (this.config.isMasterPublisher === false) throw new Error("\u5F53\u524D\u8BBE\u5907\u4E0D\u662F\u53D1\u5E03\u4E3B\u673A\uFF0C\u7981\u6B62\u53D1\u5E03");
        this.ensureFeishuConfigured();
        const generation = this.workGeneration;
        const records = await this.feishu.getPendingRecords(Date.now(), { includeUnscheduled: true });
        const parsed = records.map((r) => this.feishu.parseRecord(r));
        const now = new Date(Date.now());
        const toPublish = parsed.filter((record) => {
          const authorizedRecord = this.filterAutoPublishRecord(record);
          if (!authorizedRecord) return false;
          record = authorizedRecord;
          if (!this.recordHasPendingPlatform(record)) return false;
          if (!record.publishTime) return true;
          return new Date(record.publishTime) <= now;
        });
        return this.publishRecords(toPublish, "manual", { generation });
      }
      async publishSpecificRecord(recordId) {
        if (this.config.isMasterPublisher === false) throw new Error("\u5F53\u524D\u8BBE\u5907\u4E0D\u662F\u53D1\u5E03\u4E3B\u673A\uFF0C\u7981\u6B62\u53D1\u5E03");
        this.ensureFeishuConfigured();
        const generation = this.workGeneration;
        const targetRecord = await this.loadCurrentPendingRecord(recordId);
        let target = targetRecord;
        if (!target) throw new Error("\u627E\u4E0D\u5230\u8BE5\u8BB0\u5F55\u6216\u5DF2\u53D1\u5E03");
        const authorizedTarget = this.filterAutoPublishRecord(target);
        if (!authorizedTarget) throw new Error("\u8BE5\u8BB0\u5F55\u6CA1\u6709\u83B7\u51C6\u7531\u77E5\u53D1\u53D1\u5E03\u7684\u5E73\u53F0");
        target = authorizedTarget;
        if (!this.recordHasPendingPlatform(target)) throw new Error("\u8BE5\u8BB0\u5F55\u6CA1\u6709\u5F85\u53D1\u5E03\u7684\u5E73\u53F0");
        if (!this.isRecordDue(target)) throw new Error("\u8BE5\u8BB0\u5F55\u5C1A\u672A\u5230\u53D1\u5E03\u65F6\u95F4\uFF0C\u53EA\u80FD\u6309\u539F\u65F6\u95F4\u6392\u961F");
        for (const [key, task] of this.scheduledTasks.entries()) {
          if (task.recordId === recordId) {
            clearTimeout(task.timer);
            this.scheduledTasks.delete(key);
            this.log("info", `\u5DF2\u53D6\u6D88\u300C${target.title}\u300D\u7684\u5B9A\u65F6\u4EFB\u52A1\uFF0C\u6539\u4E3A\u7ACB\u5373\u53D1\u5E03`);
          }
        }
        return this.publishRecords([target], "manual", { generation });
      }
      start({ platforms = this.activePlatforms } = {}) {
        if (!Array.isArray(platforms) || platforms.length !== 1 || platforms[0] !== "xiaohongshu") {
          throw new Error("\u672C\u6B21\u90E8\u7F72\u5FC5\u987B\u660E\u786E\u9009\u62E9\u4E14\u53EA\u5141\u8BB8\u5C0F\u7EA2\u4E66");
        }
        const selected = [...new Set(platforms)];
        if (this.running && selected.join(",") !== this.activePlatforms.join(",")) {
          throw new Error("\u8BF7\u5148\u505C\u6B62\u8C03\u5EA6\u518D\u5207\u6362\u5E73\u53F0\u8303\u56F4");
        }
        if (this.config.isMasterPublisher === false) {
          throw new Error("\u5F53\u524D\u8BBE\u5907\u4E0D\u662F\u53D1\u5E03\u4E3B\u673A\uFF0C\u7981\u6B62\u542F\u52A8\u5B9A\u65F6\u53D1\u5E03");
        }
        if (this.running) return;
        this.activePlatforms = selected;
        this.feishu.activePlatforms = selected;
        this.workGeneration += 1;
        this.running = true;
        this.stopRequested = false;
        this.log("info", `\u{1F680} \u5B9A\u65F6\u53D1\u5E03\u670D\u52A1\u5DF2\u542F\u52A8\uFF1A${selected.map((key) => key === "xiaohongshu" ? "\u5C0F\u7EA2\u4E66" : "\u6296\u97F3").join("\u3001")}`);
        Promise.resolve().then(() => this.checkAndPublish()).catch((error) => {
          this.log("error", `\u274C \u542F\u52A8\u540E\u9996\u6B21\u626B\u63CF\u5931\u8D25: ${error.message}`);
        });
        this.scheduleNext();
      }
      scheduleNext() {
        if (!this.running) return;
        const nextTime = this.getNextCheckTime();
        const delay = Math.max(0, Math.min(nextTime.getTime() - Date.now(), 60 * 60 * 1e3));
        this.log("info", `\u23F0 \u4E0B\u6B21\u68C0\u67E5: ${nextTime.toLocaleString("zh-CN")} (${Math.round(delay / 6e4)} \u5206\u949F\u540E)`);
        this.scanTimer = setTimeout(async () => {
          await this.checkAndPublish();
          this.scheduleNext();
        }, delay);
      }
      stop() {
        this.workGeneration += 1;
        this.stopRequested = true;
        this.pendingPublishRecords.clear();
        this.running = false;
        if (this.scanTimer) {
          clearTimeout(this.scanTimer);
          this.scanTimer = null;
        }
        this.clearScheduledTasks();
        if (this.publishing) {
          this.stopRequested = true;
          this.pendingPublishRecords.clear();
          this.setProgress({
            active: true,
            stage: "stopping",
            title: "",
            recordId: "",
            platform: "",
            account: "",
            detail: "\u5DF2\u505C\u6B62\u63A5\u6536\u65B0\u4EFB\u52A1\uFF0C\u7B49\u5F85\u5F53\u524D\u6267\u884C\u4E2D\u7684\u8BB0\u5F55\u6536\u5C3E"
          });
          this.log("info", "\u23F9 \u5DF2\u505C\u6B62\u63A5\u6536\u65B0\u7684\u5B9A\u65F6\u4EFB\u52A1\uFF0C\u5F53\u524D\u6267\u884C\u4E2D\u7684\u8BB0\u5F55\u4F1A\u6536\u5C3E\u540E\u7ED3\u675F");
          return { draining: true };
        }
        this.log("info", "\u23F9 \u5B9A\u65F6\u53D1\u5E03\u670D\u52A1\u5DF2\u505C\u6B62");
        return { draining: false };
      }
      updateSchedule(schedule) {
        this.config.schedule = schedule;
        const desc = schedule.periods.map((p) => `${p.startTime}-${p.endTime}(${p.intervalMinutes}\u5206\u949F)`).join(", ");
        this.log("info", `\u2699\uFE0F \u5B9A\u65F6\u914D\u7F6E\u5DF2\u66F4\u65B0: ${desc}`);
        if (this.running) {
          if (this.scanTimer) clearTimeout(this.scanTimer);
          this.scanTimer = null;
          this.scheduleNext();
        }
      }
      getStatus() {
        return {
          running: this.running,
          activePlatforms: this.activePlatforms,
          nextCheck: this.running ? this.getNextCheckTime().toLocaleString("zh-CN") : null,
          scheduledCount: this.scheduledTasks.size,
          schedule: this.config.schedule,
          recentLogs: this.logs.slice(-50),
          currentProgress: this.currentProgress
        };
      }
    };
    module2.exports = Scheduler;
  }
});

// scripts/zhifa-integration-entry.cjs
exports.createPureHelpers = function() {
  const preparation = require_import_preparation();
  const allocator = require_scheduler_allocator();
  return { orderAttachmentsForDownload: preparation.orderAttachmentsForDownload, validateImportSchedule: allocator.validateImportSchedule, constraints: require_schedule_constraints() };
};
exports.createRuntime = function(options) {
  const storage = require_zhifa_integration_config();
  storage.configure(options);
  require_zhifa_integration_writing().configure(options.generateWriting);
  if (options.axiosAdapter) require_axios().defaults.adapter = options.axiosAdapter;
  const Feishu = require_feishu();
  const originalToken = Feishu.prototype.getAccessToken;
  Feishu.prototype.getAccessToken = async function(...args) {
    const token = await originalToken.apply(this, args);
    if (typeof token !== "string" || !token.trim()) throw new Error("\u98DE\u4E66\u8BA4\u8BC1\u672A\u8FD4\u56DE\u6709\u6548\u8BBF\u95EE\u4EE4\u724C");
    return token;
  };
  const publisher = require_publisher();
  const prep = require_import_preparation();
  const allocator = require_scheduler_allocator();
  const constraints = require_schedule_constraints();
  const reservations = require_platform_reservations();
  const fs = require("node:fs");
  const path = require("node:path");
  let scheduler;
  const feishu = new Feishu(options.config.feishu);
  feishu.findRecordByFingerprint = async (fingerprint, platform) => {
    const axios = require_axios();
    const { appToken, tableId } = feishu._resolveTable(platform);
    const response = await feishu.requestWithRetry((token) => axios.post(`https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`, { filter: { conjunction: "and", conditions: [{ field_name: "\u5BFC\u5165\u6307\u7EB9", operator: "contains", value: [fingerprint] }] } }, { headers: { Authorization: `Bearer ${token}` }, params: { page_size: 1 } }));
    if (response.data?.code || !Array.isArray(response.data?.data?.items)) throw new Error("\u5BFC\u5165\u6307\u7EB9\u67E5\u8BE2\u5931\u8D25\uFF0C\u5DF2\u963B\u6B62\u91CD\u590D\u5EFA\u5355");
    return response.data.data.items[0]?.record_id || null;
  };
  const getScheduler = () => {
    if (!scheduler) {
      const Scheduler = require_scheduler();
      scheduler = new Scheduler(options.config);
    }
    return scheduler;
  };
  return {
    feishu,
    publisher,
    scanImportFolder: prep.scanImportFolder,
    validateImportSchedule: (input) => allocator.validateImportSchedule(input, constraints),
    collectReservations: (records) => reservations.collectPlatformReservations({ feishuRecords: records }).map((item) => ({ ...item, publishTime: new Date(item.timestamp + 8 * 36e5).toISOString().slice(0, 16) + "+08:00", scope: "time" })),
    write: (input) => require_zhifa_integration_writing().generateContent(options.config.aiWriting, { topic: input.topic, imagePaths: input.imageNames, ...input.platform === "douyin" ? { douyinAccount: "\u6240\u9009\u6296\u97F3\u8D26\u53F7" } : { xiaohongshuAccount: "\u6240\u9009\u5C0F\u7EA2\u4E66\u8D26\u53F7" } }),
    testWriting: () => require_ai_writer().testConnection(options.config.aiWriting),
    getScheduler,
    activity: () => ({ running: Boolean(scheduler?.running), publishing: Boolean(scheduler?.publishing), scanning: scheduler?.scanGeneration != null, queued: scheduler?.pendingPublishRecords.size || 0 }),
    async createRecordOnce(fields, platform) {
      const writer = new Feishu(options.config.feishu);
      writer.requestWithRetry = async (fn) => fn(await writer.getAccessToken());
      return writer.createRecord(fields, platform);
    },
    status: () => scheduler ? { ...scheduler.getStatus(), scheduledTasks: scheduler.getScheduledTasks() } : { running: false, activePlatforms: [], nextCheck: null, scheduledCount: 0, scheduledTasks: [], schedule: options.config.schedule, recentLogs: [], currentProgress: null },
    authorization: () => storage.read("authorization"),
    authorize(platform, names, mappings) {
      storage.save("authorization", { ...storage.read("authorization"), [platform]: names });
      options.config.accountMapping = { ...options.config.accountMapping, [platform]: mappings };
      storage.saveConfig(options.config);
    },
    // 读取一页；沿用原token重试与字段解析，避免预览拉取/写入整表。
    async recordsPage(platform, cursor, limit = 80, filter) {
      const axios = require_axios();
      const { appToken, tableId } = feishu._resolveTable(platform);
      const response = await feishu.requestWithRetry((token) => axios.post(`https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`, { automatic_fields: true, ...filter ? { filter } : {} }, { headers: { Authorization: `Bearer ${token}` }, params: { page_size: limit, ...cursor ? { page_token: cursor } : {} } }));
      const body = response.data;
      if (body.code) throw new Error("\u98DE\u4E66\u8BB0\u5F55\u8BFB\u53D6\u5931\u8D25");
      const data = body.data;
      if (!data || !Array.isArray(data.items)) throw new Error("\u98DE\u4E66\u8FD4\u56DE\u4E86\u65E0\u6548\u8BB0\u5F55");
      if (data.has_more && (typeof data.page_token !== "string" || !data.page_token || data.page_token === cursor)) throw new Error("\u98DE\u4E66\u5206\u9875\u6807\u8BC6\u65E0\u6548");
      return { records: data.items.map((record) => feishu.parseRecord({ ...record, __platform: platform })), nextCursor: data.has_more ? data.page_token : null, hasMore: Boolean(data.has_more) };
    },
    dispose() {
      if (scheduler) scheduler.stop();
    }
  };
};
/*! Bundled license information:

mime-db/index.js:
  (*!
   * mime-db
   * Copyright(c) 2014 Jonathan Ong
   * Copyright(c) 2015-2022 Douglas Christopher Wilson
   * MIT Licensed
   *)

mime-types/index.js:
  (*!
   * mime-types
   * Copyright(c) 2014 Jonathan Ong
   * Copyright(c) 2015 Douglas Christopher Wilson
   * MIT Licensed
   *)

axios/dist/node/axios.cjs:
  (*! Axios v1.13.6 Copyright (c) 2026 Matt Zabriskie and contributors *)
*/

return module.exports;
}
export function createZhifaRuntime(options) { return createModule().createRuntime(options); }
export function createZhifaPureHelpers() { return createModule().createPureHelpers(); }
const pureHelpers = createZhifaPureHelpers();
export const orderAttachmentsForDownload = pureHelpers.orderAttachmentsForDownload;
export const validateImportSchedule = pureHelpers.validateImportSchedule;
export const constraints = pureHelpers.constraints;
