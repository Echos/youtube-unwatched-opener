const DEFAULT_SETTINGS = {
  shortcutKey: 'ctrl+enter',
  videoCount: 5,
  enabled: true,
  highlightEnabled: true,
  highlightToggleKey: 'ctrl+shift+h',
  watchLaterKey: 'r',
  bgmPlaylistKey: 'b',  // BGMプレイリストの登録・解除キー
  bgmPlaylistName: 'BGM',  // BGMキーで操作するプレイリスト名（完全一致）
  centerToastEnabled: true,  // プレイリスト操作の処理状況を画面中央にも表示するか
  showPlaylistPanel: true,
  debugMode: false,  // デバッグモード（詳細ログ出力のON/OFF）
  historyMaxCount: 10000,  // 視聴履歴の最大保持件数
  includeShorts: true,  // 未視聴動画オープナーでショート動画を含めるか
  hideRelatedVideos: true,  // 動画ページ右側の関連動画欄を非表示にするか（データ通信量削減）
  volumeNormalizeEnabled: true,  // 再生音量を目標ラウドネスに平滑化するか
  highQualityEnabled: false,  // 再生画質を1440p（無ければ1080p）に優先設定するか
  volumeTargetLufs: -14,  // 平滑化の目標ラウドネス（LUFS、-30〜-6）
  volumeVoiceEmphasis: true,  // 平滑化時に声をBGMより前に出すか
  volumeOverlayEnabled: false,  // 平滑化の調整結果を動画上にオーバーレイ表示するか
  watchLaterAutoRemoveEnabled: true,  // 見終わった動画を後で見るから外すか
  watchLaterAutoRemovePercent: 90,  // 動画の長さの何%で外すか（50〜99）
  watchLaterAutoRemoveMode: 'crossing'  // crossing: 再生して通過した時 / coverage: 再生した区間の合計 / position: 位置だけ（シーク含む）
};

let settings = DEFAULT_SETTINGS;

// デバッグログ制御機能
const debugLogController = {
  lastMessages: new Map(),
  maxSameMessageCount: 5,
  timeWindow: 10000, // 10秒間
  
  shouldLog: function(message) {
    if (!settings.debugMode) return false;
    
    const now = Date.now();
    const messageData = this.lastMessages.get(message);
    
    if (!messageData) {
      this.lastMessages.set(message, { count: 1, firstTime: now, lastTime: now });
      return true;
    }
    
    // 時間窓をリセット
    if (now - messageData.firstTime > this.timeWindow) {
      this.lastMessages.set(message, { count: 1, firstTime: now, lastTime: now });
      return true;
    }
    
    // 同じメッセージの連続出力制限
    if (messageData.count >= this.maxSameMessageCount) {
      if (messageData.count === this.maxSameMessageCount) {
        console.log(`[DEBUG-THROTTLED] 上記メッセージは制限されました（${this.timeWindow/1000}秒以内に${this.maxSameMessageCount}回以上）`);
        messageData.count++;
      }
      return false;
    }
    
    messageData.count++;
    messageData.lastTime = now;
    return true;
  },
  
  log: function(message) {
    if (this.shouldLog(message)) {
      console.log(message);
    }
  }
};

// デバッグモード時のみ出力する詳細ログ（高頻度に呼ばれる箇所向け、スロットリングなし）
function debugLog(...args) {
  if (settings.debugMode) console.log(...args);
}

// find() が値を返すまで DOM の変化のたびに調べて待つ
// timeout: 0 なら期限なし / isCancelled: true を返したら待つのをやめて reject する
function waitForCondition(find, { timeout = 0, isCancelled = null, label = '' } = {}) {
  return new Promise((resolve, reject) => {
    let observer = null;
    let timer = null;
    const finish = (settle, value) => {
      if (observer) observer.disconnect();
      clearTimeout(timer);
      settle(value);
      return true;
    };
    const check = () => {
      if (isCancelled && isCancelled()) return finish(reject, new Error(`cancelled: ${label}`));
      const found = find();
      return found ? finish(resolve, found) : false;
    };
    if (check()) return;
    // ポップアップは要素を使い回して style の変更だけで開くことがあるため、属性も監視する
    observer = new MutationObserver(check);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'hidden', 'class', 'aria-hidden', 'aria-label', 'video-id']
    });
    if (timeout > 0) {
      timer = setTimeout(() => finish(reject, new Error(`timeout: ${label}`)), timeout);
    }
  });
}

// 登録チャンネルページ（通常フィード／ショートフィード）かどうかを判定
function isSubscriptionsFeedPage(pathname = window.location.pathname) {
  return pathname === '/feed/subscriptions' ||
         pathname === '/feed/subscriptions/' ||
         pathname.startsWith('/feed/subscriptions/shorts');
}

function parseShortcut(shortcutStr) {
  const parts = shortcutStr.toLowerCase().split('+');
  return {
    ctrl: parts.includes('ctrl'),
    alt: parts.includes('alt'),
    shift: parts.includes('shift'),
    key: parts[parts.length - 1]
  };
}

function isMatchingShortcut(event, shortcutStr) {
  const shortcut = parseShortcut(shortcutStr);
  
  return event.ctrlKey === shortcut.ctrl &&
         event.altKey === shortcut.alt &&
         event.shiftKey === shortcut.shift &&
         event.key.toLowerCase() === shortcut.key;
}

// 視聴履歴管理機能
const watchHistoryManager = {
  STORAGE_KEY: 'youtube-unwatched-opener-watch-history',
  
  // 動画URLから動画IDを抽出
  extractVideoId: function(url) {
    const patterns = [
      /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([^&\n?#]+)/,
      /youtube\.com\/shorts\/([^&\n?#]+)/
    ];
    
    for (const pattern of patterns) {
      const match = url.match(pattern);
      if (match) {
        return match[1];
      }
    }
    return null;
  },
  
  // 履歴はlocalStorageから1回だけ読み込んでメモリにキャッシュする。
  // 最大10000件のJSONを判定のたびに解析すると、登録チャンネルページで
  // 動画数×履歴件数の処理がメインスレッドを塞ぎ、キー入力の反応まで遅れるため。
  // 他タブでの更新は storage イベントでキャッシュを破棄して追従する
  _cache: null,
  _idSet: null,

  invalidateCache: function() {
    this._cache = null;
    this._idSet = null;
  },

  // 履歴をlocalStorageから読み込み
  getHistory: function() {
    if (this._cache) return this._cache;
    try {
      const historyJson = localStorage.getItem(this.STORAGE_KEY);
      const history = historyJson ? JSON.parse(historyJson) : [];
      this._cache = Array.isArray(history) ? history : [];
    } catch (error) {
      debugLogController.log(`[履歴] 履歴読み込みエラー: ${error.message}`);
      this._cache = [];
    }
    return this._cache;
  },

  // videoId と、URLから抽出したID（ショート⇔通常動画の相互変換分）の集合
  getIdSet: function() {
    if (this._idSet) return this._idSet;
    const ids = new Set();
    for (const item of this.getHistory()) {
      if (item.videoId) ids.add(item.videoId);
      const urlId = item.url ? this.extractVideoId(item.url) : null;
      if (urlId) ids.add(urlId);
    }
    this._idSet = ids;
    return ids;
  },

  // 履歴をlocalStorageに保存
  saveHistory: function(history) {
    this._cache = history;
    this._idSet = null;
    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(history));
    } catch (error) {
      debugLogController.log(`[履歴] 履歴保存エラー: ${error.message}`);
    }
  },
  
  // 動画を視聴済みとして履歴に追加
  addToHistory: function(videoUrl) {
    const videoId = this.extractVideoId(videoUrl);
    if (!videoId) {
      debugLogController.log(`[履歴] 無効な動画URL: ${videoUrl}`);
      return false;
    }
    
    const history = this.getHistory();
    const timestamp = Date.now();
    const maxCount = settings.historyMaxCount || DEFAULT_SETTINGS.historyMaxCount;
    
    // 既存の履歴から同じ動画IDを削除（重複防止）
    const filteredHistory = history.filter(item => item.videoId !== videoId);
    
    // 新しいエントリを先頭に追加
    filteredHistory.unshift({
      videoId: videoId,
      url: videoUrl,
      timestamp: timestamp,
      watchedAt: new Date().toISOString()
    });
    
    // 履歴数を制限（FIFO：古いものから削除）
    if (filteredHistory.length > maxCount) {
      filteredHistory.splice(maxCount);
    }
    
    this.saveHistory(filteredHistory);
    debugLogController.log(`[履歴] 動画を履歴に追加: ${videoId} (履歴数: ${filteredHistory.length}/${maxCount})`);
    
    // Toast通知を表示
    toastController.show(`視聴履歴に保存しました (${videoId})`, 'success', 2500);
    
    return true;
  },
  
  // 動画IDが視聴済みかチェック
  isWatched: function(videoId) {
    if (!videoId) return false;
    
    const found = this.getIdSet().has(videoId);

    if (found) {
      debugLogController.log(`[履歴] 視聴済み動画を検出: ${videoId}`);
    }

    return found;
  },

  // 動画URLが視聴済みかチェック（ショート⇔通常動画の相互変換対応はIDの集合側で吸収）
  isUrlWatched: function(videoUrl) {
    return this.isWatched(this.extractVideoId(videoUrl));
  },

  // 履歴のクリア
  clearHistory: function() {
    this.invalidateCache();
    try {
      localStorage.removeItem(this.STORAGE_KEY);
      debugLogController.log('[履歴] 視聴履歴をクリアしました');
      return true;
    } catch (error) {
      debugLogController.log(`[履歴] 履歴クリアエラー: ${error.message}`);
      return false;
    }
  },
  
  // 履歴の統計情報を取得
  getHistoryStats: function() {
    const history = this.getHistory();
    return {
      count: history.length,
      maxCount: settings.historyMaxCount || DEFAULT_SETTINGS.historyMaxCount,
      oldest: history.length > 0 ? history[history.length - 1].watchedAt : null,
      newest: history.length > 0 ? history[0].watchedAt : null
    };
  }
};

// 他タブで視聴履歴が更新されたらキャッシュを破棄する
window.addEventListener('storage', (event) => {
  if (event.key === watchHistoryManager.STORAGE_KEY || event.key === null) {
    watchHistoryManager.invalidateCache();
  }
});

// 従来の未視聴判定関数（非推奨：getSimpleVideoStatus関数に統合済み）
// この関数は新しい統一判定ロジック getSimpleVideoStatus() に置き換えられました
/*
function isUnwatchedVideo(videoElement) {
  // ショート動画は除外（判定対象外）
  const isShorts = videoElement.querySelector('a[href*="/shorts/"]') !== null;
  
  if (isShorts) {
    debugLogController.log('[DEBUG] ショート動画のため判定スキップ');
    return false; // ショート動画は常に対象外
  }
  
  // デバッグ用：動画の基本情報を出力（新YouTube構造対応）
  const titleSelectors = [
    '#video-title',                    // 従来のタイトル
    '.ytd-rich-grid-media #video-title', // リッチグリッドメディア内
    'a[title]',                       // リンクのtitle属性
    '.video-title',                   // 一般的なタイトルクラス
    'h3',                            // h3タグ（新構造で多用）
    'a[href*="/watch"] span',         // 動画リンク内のspan
    'a[href*="/watch"]',             // 動画リンク自体
    '[class*="title"]'               // titleを含むクラス
  ];
  
  let titleElement = null;
  let videoTitle = 'タイトル取得不可';
  
  for (const selector of titleSelectors) {
    titleElement = videoElement.querySelector(selector);
    if (titleElement) {
      videoTitle = titleElement.textContent?.trim() || titleElement.title || titleElement.getAttribute('aria-label') || '';
      if (videoTitle && videoTitle.length > 0) {
        break;
      }
    }
  }
  
  if (!videoTitle || videoTitle === '') {
    videoTitle = 'タイトル不明';
  }
  debugLogController.log(`[DEBUG] 未視聴判定開始: "${videoTitle.substring(0, 30)}"`);
  
  // デバッグ用：要素の構造を詳細に調査（一時的）
  if (settings.debugMode) {
    const overlayElements = videoElement.querySelectorAll('[class*="overlay"], [class*="status"], [class*="progress"], [class*="resume"]');
    if (overlayElements.length > 0) {
      debugLogController.log(`[DEBUG] オーバーレイ要素発見 (${overlayElements.length}個):`);
      Array.from(overlayElements).slice(0, 3).forEach((el, i) => {
        debugLogController.log(`[DEBUG]   [${i}] ${el.tagName}.${el.className.split(' ').slice(0, 2).join('.')} - ${el.textContent?.substring(0, 20) || 'テキストなし'}`);
      });
    }
  }
  
  // 2025年9月時点のYouTube構造に対応した未視聴判定ロジック（新構造対応強化版）
  const unwatchedIndicators = [
    // 新しい青い点インジケーター（従来）
    'ytd-thumbnail-overlay-time-status-renderer [style*="blue"]',
    'ytd-thumbnail-overlay-time-status-renderer [style*="#065fd4"]',
    'ytd-thumbnail-overlay-time-status-renderer .badge-style-type-notification',
    
    // 新しいバッジ系統
    '.badge-style-type-simple.style-scope.ytd-badge-supported-renderer[style*="blue"]',
    '.badge-style-type-simple.style-scope.ytd-badge-supported-renderer[style*="#065fd4"]',
    
    // 新しいリッチグリッドメディア構造対応
    'ytd-rich-grid-media [style*="blue"]',
    'ytd-rich-grid-media [style*="#065fd4"]',
    'ytd-rich-grid-media .badge[style*="blue"]',
    '.ytd-rich-grid-media [class*="badge"][style*="blue"]',
    
    // より広範なオーバーレイ検索
    '[class*="overlay"][style*="blue"]',
    '[class*="overlay"][style*="#065fd4"]',
    '[class*="status"][style*="blue"]',
    '[class*="indicator"][style*="blue"]',
    
    // aria-labelやtitle属性ベース
    '[aria-label*="未視聴"]',
    '[title*="未視聴"]',
    '[aria-label*="unwatched"]',
    '[title*="unwatched"]',
    '[data-context-item-id] [style*="blue"]',  // コンテキストアイテム内の青い要素
    
    // 新しいオーバーレイ系統
    'ytd-thumbnail-overlay-time-status-renderer div[style*="background-color: rgb(6, 95, 212)"]',
    'ytd-thumbnail-overlay-time-status-renderer div[style*="background-color:#065fd4"]',
    
    // その他の可能性のある要素
    '.ytd-thumbnail-overlay-time-status-renderer span[style*="background"]',
    '.ytd-thumbnail-overlay-time-status-renderer .style-scope[style*="color: rgb(6, 95, 212)"]',
    
    // 動画リンクから構築された要素用の追加判定
    'img[src*="maxresdefault"] ~ * [style*="blue"]',  // サムネイルの兄弟要素の青い点
    '[class*="thumbnail"] + * [style*="blue"]',       // サムネイル隣接要素の青い点
    
    // 新YouTube構造：時間バッジのみの場合は未視聴（2025-09-04追加）
    'yt-thumbnail-badge-view-model:not([class*="live"])',  // ライブではない時間バッジ
    'yt-thumbnail-overlay-badge-view-model:not([class*="live"])'  // ライブではないオーバーレイバッジ
  ];
  
  // まず視聴済みの明示的なインジケーターをチェック
  const watchedIndicators = [
    '.ytd-thumbnail-overlay-resume-playback-renderer[style*="width: 100%"]',
    '.ytd-thumbnail-overlay-resume-playback-renderer .ytp-progress-bar[style*="width: 100%"]',
    '[data-is-watched="true"]',
    '[class*="watched"]'
  ];
  
  for (const selector of watchedIndicators) {
    const element = videoElement.querySelector(selector);
    if (element) {
      debugLogController.log(`[DEBUG] 視聴済みインジケーター検出: ${selector} -> 視聴済み判定`);
      return false;
    }
  }
  
  // 未視聴インジケーターをチェック
  for (const selector of unwatchedIndicators) {
    const element = videoElement.querySelector(selector);
    if (element) {
      // デバッグ情報を出力
      debugLogController.log(`[DEBUG] 未視聴インジケーター検出: ${selector} -> 未視聴判定`);
      return true;
    }
  }
  
  // プログレスバーによる判定（改良版）
  const progressBars = [
    '.ytd-thumbnail-overlay-resume-playback-renderer',
    'ytd-thumbnail-overlay-resume-playback-renderer',
    '.progress-bar',
    '[class*="progress"]'
  ];
  
  let hasProgressBar = false;
  for (const selector of progressBars) {
    const progressBar = videoElement.querySelector(selector);
    if (progressBar) {
      hasProgressBar = true;
      
      // 進行状況を確認
      const watchedOverlay = progressBar.querySelector('[style*="width"]');
      if (watchedOverlay) {
        const widthStyle = watchedOverlay.style.width;
        const widthMatch = widthStyle.match(/(\d+(?:\.\d+)?)/);
        if (widthMatch) {
          const width = parseFloat(widthMatch[1]);
          if (width === 0 || width < 1) {
            debugLogController.log(`[DEBUG] プログレスバー幅0%検出 -> 未視聴判定: ${width}%`);
            return true;
          }
        }
      } else {
        // プログレスバー要素はあるが、進行状況がない = 未視聴
        debugLogController.log('[DEBUG] プログレスバー要素あり、進行状況なし -> 未視聴判定');
        return true;
      }
      break;
    }
  }
  
  // プログレスバーがない場合の判定を保守的に変更
  if (!hasProgressBar) {
    // ライブやプレミアでない場合のみ、より詳細な検証を実行
    if (!checkIsLive(videoElement) && !checkIsPremiere(videoElement)) {
      // 追加の未視聴インジケーターを詳細に検索
      const additionalUnwatchedIndicators = [
        // より具体的なセレクタ
        'ytd-thumbnail-overlay-time-status-renderer[overlay-style="DEFAULT"]',
        '.ytd-thumbnail-overlay-time-status-renderer[style*="display: block"]',
        // 新しいYouTube構造に対応
        '[class*="unwatched"]',
        '[class*="new"]',
        '[data-is-watched="false"]'
      ];
      
      // 新YouTube構造：時間バッジがある場合の特別な判定（2025-09-04追加）
      const timeBadges = videoElement.querySelectorAll('yt-thumbnail-badge-view-model, yt-thumbnail-overlay-badge-view-model');
      if (timeBadges.length > 0) {
        for (const badge of timeBadges) {
          const badgeText = badge.textContent?.trim() || '';
          // 時間形式（MM:SS または HH:MM:SS）かつライブではない場合
          if (badgeText.match(/^\d+:\d{2}(:\d{2})?$/) && !badgeText.includes('ライブ') && !badgeText.includes('LIVE')) {
            debugLogController.log(`[DEBUG] 新YouTube構造：時間バッジ検出 "${badgeText}" -> 未視聴判定`);
            return true;
          }
        }
      }
      
      for (const selector of additionalUnwatchedIndicators) {
        if (videoElement.querySelector(selector)) {
          debugLogController.log(`[DEBUG] 追加未視聴インジケーター検出: ${selector} -> 未視聴判定`);
          return true;
        }
      }
      
      debugLogController.log('[DEBUG] プログレスバーなし、明示的未視聴インジケーターも見つからず -> デフォルトで未視聴判定（保守的）');
      return true;
    }
  }
  
  debugLogController.log('[DEBUG] 明確な判定ができず -> デフォルトで未視聴判定（新YouTube構造対応）');
  return true;
}
*/

// isUnwatchedShortsVideo 関数は削除（ショート動画の視聴状態判定は行わない）

function isShortVideo(videoElement) {
  // 方法1: ショートリンクの存在確認
  const hasShortLink = videoElement.querySelector('a[href*="/shorts/"]');
  if (hasShortLink) {
    return true;
  }
  
  // 方法2: ショート動画専用要素の確認
  const isReelRenderer = videoElement.tagName === 'YTD-REEL-ITEM-RENDERER' || 
                         videoElement.closest('ytd-reel-item-renderer');
  if (isReelRenderer) {
    return true;
  }
  
  // 方法3: ショート動画の特徴的なクラスや属性の確認
  const shortIndicators = [
    '[class*="reel"]',
    '[class*="shorts"]', 
    '[class*="Short"]',
    '[data-is-short="true"]',
    '[aria-label*="ショート"]',
    '[aria-label*="Short"]',
    '[title*="ショート"]',
    '[title*="Short"]',
    '[data-content-type="shorts"]',
    '[data-video-type="shorts"]'
  ];
  
  for (const selector of shortIndicators) {
    if (videoElement.querySelector(selector) || videoElement.matches(selector)) {
      return true;
    }
  }
  
  // 方法4: 縦向きアスペクト比のサムネイル確認（9:16比率）
  const thumbnails = videoElement.querySelectorAll('ytd-thumbnail, img');
  for (const thumbnail of thumbnails) {
    const style = thumbnail.getAttribute('style') || '';
    if (style.includes('aspect-ratio: 9/16') || 
        style.includes('aspect-ratio:9/16') ||
        style.includes('aspect-ratio: 0.5625') ||
        style.includes('aspect-ratio:0.5625')) {
      return true;
    }
  }
  
  // 方法5: YouTubeの動画時間表示でショート動画を識別（60秒以下）
  const timeIndicators = videoElement.querySelectorAll('.ytd-thumbnail-overlay-time-status-renderer, #time-status, .badge-time');
  for (const timeElement of timeIndicators) {
    const timeText = timeElement.textContent?.trim();
    if (timeText) {
      // 60秒以下の短い動画かつ特定のスタイルを持つ場合はショート動画とみなす
      const timeMatch = timeText.match(/^(\d{1,2}):(\d{2})$/);
      if (timeMatch) {
        const minutes = parseInt(timeMatch[1]);
        const seconds = parseInt(timeMatch[2]);
        const totalSeconds = minutes * 60 + seconds;
        if (totalSeconds <= 60) {
          // 縦型レイアウトやショート特有の要素があるかチェック
          const hasVerticalLayout = videoElement.querySelector('[class*="vertical"], [style*="aspect-ratio"], [data-shorts]');
          if (hasVerticalLayout) {
            return true;
          }
        }
      }
    }
  }
  
  // 方法6: DOM内のテキストコンテンツからショート動画を識別
  const textContent = videoElement.textContent || '';
  if (textContent.includes('#Shorts') || textContent.includes('#shorts') || textContent.includes('ショート動画')) {
    return true;
  }
  
  // 方法7: データ属性やカスタム属性の確認
  const dataAttributes = videoElement.getAttributeNames ? videoElement.getAttributeNames() : [];
  for (const attr of dataAttributes) {
    const value = videoElement.getAttribute(attr);
    if (attr.includes('short') || (value && value.includes('/shorts/'))) {
      return true;
    }
  }
  
  return false;
}

function getVideoUrl(videoElement) {
  // 2025年9月構造変更対応: より幅広いリンク検索（書き換え済みショート動画含む）
  const linkSelectors = [
    'a[href*="/watch?v="]',              // 従来の動画リンク
    'a[href*="/watch"]',                 // より広範な動画リンク
    'a[href*="/shorts/"]',               // ショート動画リンク（書き換え前）
    'a[data-converted="true"]',          // 書き換え済みショート動画リンク
    '[data-context-item-id] a[href*="/watch"]', // 新しいコンテキストアイテム内のリンク
    '[data-context-item-id] a[href*="/shorts/"]', // 新しいコンテキストアイテム内のショートリンク
    '[data-context-item-id] a[data-converted="true"]' // 新しいコンテキストアイテム内の書き換え済みリンク
  ];
  
  for (const selector of linkSelectors) {
    const linkElement = videoElement.querySelector(selector);
    if (linkElement) {
      const url = linkElement.href;
      // 通常動画とショート動画の両方を取得
      if (url.includes('/watch') || url.includes('/shorts/')) {
        debugLogController.log(`[URL取得] セレクタ "${selector}" で取得: ${url}`);
        return url;
      }
    }
  }
  
  // リンクが見つからない場合、親要素から動画リンクを探索
  if (videoElement.tagName === 'A' && videoElement.href) {
    const url = videoElement.href;
    if (url.includes('/watch') || url.includes('/shorts/')) {
      debugLogController.log(`[URL取得] 親要素から取得: ${url}`);
      return url;
    }
  }
  
  debugLogController.log('[URL取得] URLが見つかりませんでした');
  return null;
}

function getVideoTimestamp(videoElement) {
  const timeSelectors = [
    '#metadata-line span:nth-child(2)',
    '.ytd-video-meta-block #metadata-line span:last-child',
    'ytd-video-meta-block #metadata-line span',
    '[id="metadata-line"] span',
    '.style-scope.ytd-video-meta-block span'
  ];
  
  for (const selector of timeSelectors) {
    const timeElement = videoElement.querySelector(selector);
    if (timeElement) {
      const timeText = timeElement.textContent.trim();
      const timePattern = /(\d+)\s*(分|時間|日|週間|か月|年)前/;
      const match = timeText.match(timePattern);
      
      if (match) {
        const value = parseInt(match[1]);
        const unit = match[2];
        
        const now = Date.now();
        switch (unit) {
          case '分': return now - (value * 60 * 1000);
          case '時間': return now - (value * 60 * 60 * 1000);
          case '日': return now - (value * 24 * 60 * 60 * 1000);
          case '週間': return now - (value * 7 * 24 * 60 * 60 * 1000);
          case 'か月': return now - (value * 30 * 24 * 60 * 60 * 1000);
          case '年': return now - (value * 365 * 24 * 60 * 60 * 1000);
        }
      }
    }
  }
  
  const orderIndex = Array.from(document.querySelectorAll('#contents ytd-rich-item-renderer, #contents ytd-video-renderer, #contents ytd-reel-item-renderer')).indexOf(videoElement);
  return Date.now() - (orderIndex * 1000);
}

function findPlaylistVideos() {
  debugLog('[DEBUG] プレイリスト動画検索開始');

  const videoElements = document.querySelectorAll('#contents ytd-playlist-video-renderer');
  debugLog(`[DEBUG] プレイリスト動画要素数: ${videoElements.length}`);

  const videos = [];

  for (let i = 0; i < videoElements.length; i++) {
    const videoElement = videoElements[i];

    const linkElement = videoElement.querySelector('a#video-title[href*="/watch?v="]');
    if (!linkElement) {
      debugLog(`[DEBUG] 動画${i}: リンク要素が見つかりません`);
      continue;
    }

    let videoUrl = linkElement.href;

    if (videoUrl.includes('/shorts/')) {
      videoUrl = videoUrl.replace('/shorts/', '/watch?v=');
      debugLog(`[DEBUG] ショート動画を通常動画に変換: ${videoUrl}`);
    }

    videos.push({
      url: videoUrl,
      timestamp: i
    });

    debugLog(`[DEBUG] 動画${i}: ${videoUrl}`);
  }

  debugLog(`[DEBUG] プレイリスト動画検索完了 - 合計: ${videos.length}本`);

  return videos;
}

function findUnwatchedVideos() {
  // ページ制限: 未視聴動画検索は登録チャンネルページ（ショートフィード含む）でのみ動作
  const currentPath = window.location.pathname;
  const isAllowedPage = isSubscriptionsFeedPage(currentPath);

  if (!isAllowedPage) {
    debugLog(`[DEBUG] 未視聴動画検索スキップ: 対象外ページ (${currentPath})`);
    console.log(`[INFO] 未視聴動画オープナーは登録チャンネルページ（/feed/subscriptions）でのみ動作します。`);
    return []; // 対象外のページでは空配列を返す
  }
  
  debugLog(`[DEBUG] 未視聴動画検索実行: 対象ページ (${currentPath})`);
  
  // ハイライト機能と統一したセレクタを使用
  const videoElements = document.querySelectorAll('#contents ytd-rich-item-renderer');
  
  debugLog(`[DEBUG] 未視聴動画検索開始 - 要素数: ${videoElements.length}`);
  
  const unwatchedVideos = [];
  let totalElements = videoElements.length;
  let shortsExcluded = 0;
  let scheduledExcluded = 0;
  let liveExcluded = 0;
  let premiereExcluded = 0;
  let regularVideosFound = 0;

  for (const videoElement of videoElements) {
    // 新しい統一判定ロジックを使用
    const status = getSimpleVideoStatus(videoElement);
    debugLogController.log(`[DEBUG] 動画要素判定: ${status}`);

    // 配信予定、視聴済み動画（プレミア・LIVE・ショート）を除外
    if (status === 'shorts-watched') {
      shortsExcluded++;
      debugLog('[DEBUG] 視聴済みショート動画を除外');
      continue;
    }

    if (status === 'scheduled') {
      scheduledExcluded++;
      debugLog('[DEBUG] 配信予定動画を除外');
      continue;
    }

    if (status === 'live-watched') {
      liveExcluded++;
      debugLog('[DEBUG] 視聴済みライブ動画を除外');
      continue;
    }

    if (status === 'premiere-watched') {
      premiereExcluded++;
      debugLog('[DEBUG] 視聴済みプレミア動画を除外');
      continue;
    }

    // 未視聴動画、未視聴LIVE動画、プレミア動画を対象とする
    // ショート動画は設定に応じて含める
    const includeThisStatus = status === 'unwatched' || status === 'live' || status === 'premiere' ||
                             (settings.includeShorts && (status === 'shorts-unwatched' || status === 'shorts'));
    
    debugLogController.log(`[DEBUG] includeThisStatus: ${includeThisStatus}, settings.includeShorts: ${settings.includeShorts}, status: ${status}`);
    
    if (includeThisStatus) {
      const url = getVideoUrl(videoElement);
      debugLogController.log(`[DEBUG] URL取得結果: ${url}`);
      
      // URLが有効であることを確認（ショート動画も含める）
      if (url) {
        regularVideosFound++;
        const videoType = status === 'live' ? 'LIVE' :
                          status === 'premiere' ? 'プレミア' :
                          (status === 'shorts-unwatched' || status === 'shorts') ? 'ショート' : '通常';
        debugLog(`[DEBUG] 未視聴${videoType}動画を追加: ${url}`);
        unwatchedVideos.push({
          url: url,
          timestamp: getVideoTimestamp(videoElement),
          element: videoElement,
          type: status
        });
      }
    }
  }
  
  debugLog(`[DEBUG] 検索結果 - 合計要素: ${totalElements}, 視聴済みショート除外: ${shortsExcluded}, 配信予定除外: ${scheduledExcluded}, 視聴済みライブ除外: ${liveExcluded}, 視聴済みプレミア除外: ${premiereExcluded}, 未視聴動画（LIVE・プレミア・ショート含む): ${regularVideosFound}`);
  
  return unwatchedVideos.sort((a, b) => a.timestamp - b.timestamp);
}

function openUnwatchedVideos() {
  if (!settings.enabled) {
    return;
  }

  const currentPath = window.location.pathname;
  const urlParams = new URLSearchParams(window.location.search);
  const isWatchLaterPlaylist = currentPath === '/playlist' && urlParams.get('list') === 'WL';

  let videos;
  let messagePrefix;

  if (isWatchLaterPlaylist) {
    debugLog('[DEBUG] 後で見るリストページで動画を開きます');
    videos = findPlaylistVideos();
    messagePrefix = 'YouTube後で見るオープナー';
  } else {
    debugLog('[DEBUG] 登録チャンネルページで未視聴動画を開きます');
    videos = findUnwatchedVideos();
    messagePrefix = 'YouTube未視聴動画オープナー';
  }

  const videosToOpen = videos.slice(0, settings.videoCount);

  if (videosToOpen.length === 0) {
    console.log(`${messagePrefix}: 動画が見つかりませんでした`);
    return;
  }

  const videoUrls = videosToOpen.map(video => video.url);
  const uniqueUrls = [...new Set(videoUrls)];

  if (uniqueUrls.length === 0) {
    console.log(`${messagePrefix}: 有効な動画が見つかりませんでした`);
    return;
  }

  console.log(`${messagePrefix}: ${uniqueUrls.length}本の動画を開きます`);

  uniqueUrls.forEach(url => {
    console.log(`開くURL: ${url}`);
    // 視聴履歴に即座に追加
    watchHistoryManager.addToHistory(url);
    
    browserAPI.runtime.sendMessage({
      action: 'openTab',
      url: url
    });
  });
}

document.addEventListener('keydown', function(event) {
  if (event.target.tagName === 'INPUT' || 
      event.target.tagName === 'TEXTAREA' || 
      event.target.isContentEditable) {
    return;
  }
  
  if (isMatchingShortcut(event, settings.shortcutKey)) {
    event.preventDefault();
    const currentPath = window.location.pathname;
    const urlParams = new URLSearchParams(window.location.search);
    const isWatchLaterPlaylist = currentPath === '/playlist' && urlParams.get('list') === 'WL';

    if (isSubscriptionsFeedPage(currentPath) || isWatchLaterPlaylist) {
      openUnwatchedVideos();
    }
  }
  
  if (isMatchingShortcut(event, settings.highlightToggleKey)) {
    event.preventDefault();
    toggleHighlighting();
  }
  
  const playlistTarget = isMatchingShortcut(event, settings.watchLaterKey) ? WATCH_LATER_TARGET
    : isMatchingShortcut(event, settings.bgmPlaylistKey) ? getBgmPlaylistTarget()
    : null;
  if (playlistTarget) {
    event.preventDefault();
    if ((window.location.pathname.startsWith('/watch') || window.location.pathname.startsWith('/shorts')) &&
        window.location.pathname !== '/') {
      savedFocusBeforePlaylistPanel = document.activeElement;
      togglePlaylist(playlistTarget);
    }
  }
  
  // 視聴済み履歴への保存（+キー）
  if (event.key === '+') {
    event.preventDefault();
    if ((window.location.pathname.startsWith('/watch') || window.location.pathname.startsWith('/shorts')) && 
        window.location.pathname !== '/') {
      const success = watchHistoryManager.addToHistory(window.location.href);
      if (success) {
        console.log('[視聴履歴] +キーで視聴済みに登録しました');
      }
    }
  }
  
  if (event.key === 'p' && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
    event.preventDefault();
    if ((window.location.pathname.startsWith('/watch') || window.location.pathname.startsWith('/shorts')) && 
        window.location.pathname !== '/') {
      console.log('[pキー] プレイリストパネル再配置を実行');
      createPlaylistPanel();
    }
  }
});

browserAPI.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'getUnwatchedCount') {
    if (isSubscriptionsFeedPage()) {
      const unwatchedVideos = findUnwatchedVideos();
      sendResponse({ count: unwatchedVideos.length });
    } else {
      sendResponse({ count: 0 });
    }
  }
});

function getVideoStatus(videoElement) {
  // まず履歴チェックを追加（最優先）
  const url = getVideoUrl(videoElement);
  if (url && watchHistoryManager.isUrlWatched(url)) {
    if (settings.debugMode) {
      debugLogController.log(`[DEBUG] 履歴に存在する動画のため視聴済みと判定: ${url}`);
    }
    return 'watched';
  }

  const isLive = checkIsLive(videoElement);
  const isPremiere = checkIsPremiere(videoElement);
  const isScheduled = checkIsScheduled(videoElement);
  const isUnwatched = isUnwatchedVideo(videoElement);
  
  // デバッグ情報: 各判定結果を出力
  if (settings.debugMode) {
    debugLogController.log(`[DEBUG] 動画ステータス判定: Live=${isLive}, Premiere=${isPremiere}, Scheduled=${isScheduled}, Unwatched=${isUnwatched}`);
  }
  
  // 優先度ベースの排他的ステータス決定システム
  // 1. ライブ配信は最高優先度（現在配信中の動画）
  if (isLive) {
    // ライブ配信で視聴済みかどうかを判定
    if (!isUnwatched) {
      if (settings.debugMode) {
        debugLogController.log(`[DEBUG] ステータス決定: live-watched (ライブ配信 + 視聴済み)`);
      }
      return 'live-watched';
    } else {
      if (settings.debugMode) {
        debugLogController.log(`[DEBUG] ステータス決定: live (ライブ配信 + 未視聴)`);
      }
      return 'live';
    }
  }
  
  // 2. プレミア公開（特別な形式の公開）
  if (isPremiere) {
    if (settings.debugMode) {
      debugLogController.log(`[DEBUG] ステータス決定: premiere (プレミア公開)`);
    }
    return 'premiere';
  }
  
  // 3. 公開予定（未来の動画）
  if (isScheduled) {
    if (settings.debugMode) {
      debugLogController.log(`[DEBUG] ステータス決定: scheduled (公開予定)`);
    }
    return 'scheduled';
  }
  
  // 4. 通常動画の視聴状態判定
  if (isUnwatched) {
    if (settings.debugMode) {
      debugLogController.log(`[DEBUG] ステータス決定: unwatched (未視聴)`);
    }
    return 'unwatched';
  }
  
  // 5. デフォルト: 視聴済み
  if (settings.debugMode) {
    debugLogController.log(`[DEBUG] ステータス決定: watched (視聴済み - デフォルト)`);
  }
  return 'watched';
}

function checkIsLive(videoElement) {
  // 1. 明確なライブバッジの確認
  const liveIndicators = [
    '.badge-style-type-live-now',
    '.ytd-badge-supported-renderer[aria-label*="ライブ"]',
    '.ytd-badge-supported-renderer[aria-label*="LIVE"]',
    '.live-badge',
    
    // 新YouTube構造のライブバッジ対応（2025-09-04追加）
    'yt-thumbnail-overlay-badge-view-model',     // 新しいライブオーバーレイ
    'yt-thumbnail-badge-view-model',             // 新しいライブバッジ
    '[class*="badge-view-model"]',               // バッジビューモデル系
    '[class*="overlay-badge"]',                  // オーバーレイバッジ系
    
    // 追加のライブ関連要素
    '[aria-label*="Live"]',
    '[aria-label*="ライブ"]',
    '[aria-label*="生放送"]'
  ];
  
  for (const selector of liveIndicators) {
    const element = videoElement.querySelector(selector);
    if (element) {
      const text = element.textContent?.toLowerCase() || '';
      const ariaLabel = element.getAttribute('aria-label')?.toLowerCase() || '';
      
      // より厳格なライブ判定
      if ((text.includes('live') && !text.includes('delivered')) || 
          text.includes('ライブ') || text.includes('生放送') ||
          (ariaLabel.includes('live') && !ariaLabel.includes('delivered')) || 
          ariaLabel.includes('ライブ') || ariaLabel.includes('生放送')) {
        return true;
      }
    }
  }
  
  // 2. 赤色背景のライブ要素を確認
  const liveTextElements = videoElement.querySelectorAll('span, div');
  for (const element of liveTextElements) {
    const text = element.textContent?.trim();
    if (text === 'LIVE' || text === 'ライブ配信中' || text === 'ライブ中' || text === '生放送') {
      const styles = window.getComputedStyle(element);
      // 赤色背景または赤色テキストのライブ表示
      if (styles.backgroundColor.includes('255, 0, 0') || 
          styles.color.includes('255, 0, 0') ||
          styles.backgroundColor.includes('rgb(255, 0, 0)') || 
          styles.color.includes('rgb(255, 0, 0)')) {
        return true;
      }
    }
  }
  
  // 3. ライブストリーミング関連のCSSクラスを確認
  const hasLiveClass = videoElement.querySelector('[class*="live"], [class*="streaming"]');
  if (hasLiveClass) {
    const text = hasLiveClass.textContent?.toLowerCase() || '';
    if (text.includes('live') || text.includes('ライブ')) {
      return true;
    }
  }
  
  return false;
}

function checkIsPremiere(videoElement) {
  // 1. 明確なプレミアバッジの確認
  const premiereIndicators = [
    '.badge-style-type-premiere',
    '.ytd-badge-supported-renderer[aria-label*="プレミア"]',
    '.premiere-badge',
    
    // 新YouTube構造のプレミア関連要素
    '[aria-label*="Premiere"]',
    '[aria-label*="premiere"]',
    '[aria-label*="プレミア"]',
    '[aria-label*="プレミア公開"]',
    '[class*="premiere"]'
  ];
  
  for (const selector of premiereIndicators) {
    const element = videoElement.querySelector(selector);
    if (element) {
      const text = element.textContent?.toLowerCase() || '';
      const ariaLabel = element.getAttribute('aria-label')?.toLowerCase() || '';
      
      // プレミア関連のキーワード検索（より厳格に）
      if (text.includes('premiere') || text.includes('プレミア') || text.includes('プレミア公開') ||
          ariaLabel.includes('premiere') || ariaLabel.includes('プレミア') || ariaLabel.includes('プレミア公開')) {
        return true;
      }
    }
  }
  
  // 2. プレミア関連のテキスト要素を確認
  const premiereTextElements = videoElement.querySelectorAll('span, div');
  for (const element of premiereTextElements) {
    const text = element.textContent?.trim();
    // より具体的なプレミア表示を探す
    if (text === 'PREMIERE' || text === 'Premiere' || text === 'プレミア公開' || text === 'プレミア') {
      return true;
    }
  }
  
  return false;
}

function checkIsScheduled(videoElement) {
  // 1. 明確なスケジュールバッジの確認
  const scheduledIndicators = [
    '.badge-style-type-upcoming',
    '.ytd-badge-supported-renderer[aria-label*="公開予定"]',
    '.ytd-badge-supported-renderer[aria-label*="配信予定"]',
    '.scheduled-badge'
  ];
  
  for (const selector of scheduledIndicators) {
    const element = videoElement.querySelector(selector);
    if (element) {
      const text = element.textContent?.toLowerCase() || '';
      const ariaLabel = element.getAttribute('aria-label')?.toLowerCase() || '';
      
      if (text.includes('公開予定') || text.includes('配信予定') || text.includes('scheduled') ||
          ariaLabel.includes('公開予定') || ariaLabel.includes('配信予定') || ariaLabel.includes('scheduled')) {
        return true;
      }
    }
  }

  // 2. 明確なスケジュール関連のテキスト（動画の長さではない形式）
  const scheduledTextElements = videoElement.querySelectorAll('span, div');
  for (const element of scheduledTextElements) {
    const text = element.textContent?.trim();
    
    // 明確なスケジューリング関連の文言のみチェック
    if (text && (text.includes('公開予定') || text.includes('配信予定') || 
                 text.includes('Scheduled') || text.includes('Upcoming'))) {
      return true;
    }
    
    // 日付形式 (MM/DD, YYYY/MM/DD など) の厳密チェック - ただし動画時間は除外
    const datePattern = /^(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{4}\/\d{1,2}\/\d{1,2})$/;
    const timeOnlyPattern = /^\d{1,2}:\d{2}$/; // 動画の長さ（5:30など）
    
    if (text && datePattern.test(text) && !timeOnlyPattern.test(text)) {
      // 日付形式が見つかった場合、近辺にスケジュール関連の文言があるかチェック
      const surroundingText = (element.parentElement?.textContent || '').toLowerCase();
      if (surroundingText.includes('公開予定') || surroundingText.includes('配信予定') || 
          surroundingText.includes('scheduled') || surroundingText.includes('upcoming')) {
        return true;
      }
    }
  }
  
  // 3. サムネイルオーバーレイでのスケジュール確認
  const thumbnailOverlay = videoElement.querySelector('.ytd-thumbnail-overlay-time-status-renderer');
  if (thumbnailOverlay) {
    const overlayText = thumbnailOverlay.textContent?.toLowerCase() || '';
    if (overlayText.includes('公開予定') || overlayText.includes('scheduled')) {
      return true;
    }
  }
  
  return false;
}

function applyHighlightToVideo(videoElement) {
  // 短時間での重複処理を防ぐチェック
  const currentTime = Date.now();
  const lastProcessed = videoElement.dataset.lastHighlightProcessed;
  
  if (lastProcessed && (currentTime - parseInt(lastProcessed)) < 500) {
    debugLogController.log(`[DEBUG] 重複ハイライト処理をスキップ (${currentTime - parseInt(lastProcessed)}ms前に処理済み)`);
    return;
  }
  
  const status = getVideoStatus(videoElement);
  
  // 現在のステータスと同じ場合はスキップ（不要な処理を避ける）
  const currentStatus = videoElement.dataset.currentHighlightStatus;
  if (currentStatus === status) {
    debugLogController.log(`[DEBUG] 同一ステータス (${status}) のため処理をスキップ`);
    return;
  }
  
  // 動画タイトル取得（isUnwatchedVideo関数と統一されたロジック）
  const titleSelectors = [
    '#video-title', '.ytd-rich-grid-media #video-title', 'a[title]', '.video-title',
    'h3', 'a[href*="/watch"] span', 'a[href*="/watch"]', '[class*="title"]'
  ];
  
  let titleElement = null;
  let videoTitle = 'タイトル取得不可';
  
  for (const selector of titleSelectors) {
    titleElement = videoElement.querySelector(selector);
    if (titleElement) {
      videoTitle = titleElement.textContent?.trim() || titleElement.title || titleElement.getAttribute('aria-label') || '';
      if (videoTitle && videoTitle.length > 0) {
        break;
      }
    }
  }
  
  if (!videoTitle || videoTitle === '') {
    videoTitle = 'タイトル不明';
  }
  
  const linkElement = videoElement.querySelector('a[href*="/watch"]');
  const videoUrl = linkElement ? linkElement.href : '動画URL不明';
  
  debugLogController.log(`[DEBUG] 動画ハイライト適用: "${videoTitle.substring(0, 30)}" - ステータス: ${status} (前回: ${currentStatus || 'なし'})`);
  
  // 全てのハイライトクラスを削除
  videoElement.classList.remove(
    'youtube-unwatched-opener-unwatched',
    'youtube-unwatched-opener-live',
    'youtube-unwatched-opener-watched',
    'youtube-unwatched-opener-premiere',
    'youtube-unwatched-opener-live-watched',
    'youtube-unwatched-opener-scheduled'
  );
  
  // ステータスに応じて適切なクラスを追加
  switch (status) {
    case 'unwatched':
      videoElement.classList.add('youtube-unwatched-opener-unwatched');
      debugLogController.log(`[DEBUG] 未視聴ハイライト適用: "${videoTitle.substring(0, 30)}"`);
      break;
    case 'live':
      videoElement.classList.add('youtube-unwatched-opener-live');
      debugLogController.log(`[DEBUG] ライブハイライト適用: "${videoTitle.substring(0, 30)}"`);
      break;
    case 'live-watched':
      videoElement.classList.add('youtube-unwatched-opener-live-watched');
      debugLogController.log(`[DEBUG] 視聴済みライブハイライト適用: "${videoTitle.substring(0, 30)}"`);
      break;
    case 'premiere':
      videoElement.classList.add('youtube-unwatched-opener-premiere');
      debugLogController.log(`[DEBUG] プレミアハイライト適用: "${videoTitle.substring(0, 30)}"`);
      break;
    case 'scheduled':
      videoElement.classList.add('youtube-unwatched-opener-scheduled');
      debugLogController.log(`[DEBUG] 公開予定（非表示）適用: "${videoTitle.substring(0, 30)}"`);
      break;
    case 'watched':
      videoElement.classList.add('youtube-unwatched-opener-watched');
      debugLogController.log(`[DEBUG] 視聴済み（非表示）適用: "${videoTitle.substring(0, 30)}"`);
      break;
  }
  
  // 処理済みフラグを更新
  videoElement.dataset.lastHighlightProcessed = currentTime.toString();
  videoElement.dataset.currentHighlightStatus = status;
}

function updateHighlighting() {
  // 破綻したハイライト処理を無効化
  // TODO: 新しいシンプルなハイライト機能に置き換え予定
  if (settings.highlightEnabled) {
    document.body.classList.remove('youtube-unwatched-opener-highlight-disabled');
    applySimpleHighlighting();
  } else {
    document.body.classList.add('youtube-unwatched-opener-highlight-disabled');
  }
}

// YouTube構造変更時の情報収集関数
function outputYouTubeStructureInfo() {
  console.log('============= YouTube構造変更診断情報 =============');
  console.log('拡張機能：YouTube未視聴動画オープナー');
  console.log('日付:', new Date().toISOString());
  console.log('URL:', window.location.href);
  console.log('User Agent:', navigator.userAgent);
  
  // 基本的なYouTube要素の存在確認
  const basicElements = [
    'ytd-app',
    'ytd-page-manager', 
    '#contents',
    '#primary',
    '#secondary',
    'ytd-browse',
    'ytd-two-column-browse-results-renderer'
  ];
  
  console.log('\n--- 基本YouTube要素の存在確認 ---');
  basicElements.forEach(selector => {
    const elements = document.querySelectorAll(selector);
    console.log(`${selector}: ${elements.length}個`);
    if (elements.length > 0) {
      console.log(`  - 最初の要素のクラス:`, elements[0].className);
    }
  });
  
  // 動画関連要素の調査
  const videoSelectors = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer', 
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-playlist-video-renderer',
    'ytd-reel-item-renderer',
    '[class*="video"]',
    '[class*="rich"]',
    '[class*="item-renderer"]'
  ];
  
  console.log('\n--- 動画関連要素の調査 ---');
  videoSelectors.forEach(selector => {
    const elements = document.querySelectorAll(selector);
    console.log(`${selector}: ${elements.length}個`);
    
    if (elements.length > 0 && elements.length <= 3) {
      // 3個以下の場合、詳細情報を出力
      Array.from(elements).forEach((el, index) => {
        console.log(`  [${index}] クラス:`, el.className);
        console.log(`  [${index}] タグ:`, el.tagName);
        console.log(`  [${index}] 内容(50文字):`, el.textContent?.substring(0, 50) || 'なし');
      });
    }
  });
  
  // コンテンツエリアの調査
  const contentsArea = document.querySelector('#contents');
  if (contentsArea) {
    console.log('\n--- #contents エリア内の要素調査 ---');
    const childElements = Array.from(contentsArea.children);
    childElements.forEach((child, index) => {
      console.log(`子要素[${index}]:`, child.tagName, child.className);
      if (index < 5) { // 最初の5つの子要素のみ詳細出力
        const grandChildren = Array.from(child.children);
        grandChildren.slice(0, 3).forEach((grandChild, gIndex) => {
          console.log(`  孫要素[${gIndex}]:`, grandChild.tagName, grandChild.className.substring(0, 50));
        });
      }
    });
  }
  
  // 新しい可能性のある要素パターンを探索
  console.log('\n--- 新しい可能性のある要素パターン ---');
  const potentialNewPatterns = [
    '[data-testid*="video"]',
    '[aria-label*="video"]', 
    '[role="article"]',
    '[role="listitem"]',
    '.video-renderer',
    '.rich-item',
    '[class*="2025"]',
    '[class*="thumbnail"]'
  ];
  
  potentialNewPatterns.forEach(selector => {
    const elements = document.querySelectorAll(selector);
    if (elements.length > 0) {
      console.log(`${selector}: ${elements.length}個 - 有望な候補`);
      if (elements.length <= 2) {
        Array.from(elements).forEach((el, index) => {
          console.log(`  [${index}] クラス:`, el.className.substring(0, 100));
        });
      }
    }
  });
  
  // 未視聴インジケーターの調査
  console.log('\n--- 未視聴インジケーター調査 ---');
  const unwatchedPatterns = [
    '[style*="blue"]',
    '[style*="#065fd4"]',
    '[style*="rgb(6, 95, 212)"]', 
    '.badge',
    '[class*="badge"]',
    '[class*="notification"]',
    '[aria-label*="未視聴"]',
    '[aria-label*="unwatched"]'
  ];
  
  unwatchedPatterns.forEach(selector => {
    const elements = document.querySelectorAll(selector);
    if (elements.length > 0) {
      console.log(`${selector}: ${elements.length}個`);
    }
  });
  
  console.log('\n============= 診断情報終了 =============');
  console.log('この情報を拡張機能の開発者に提供してください。');
  console.log('GitHub Issues: https://github.com/your-repo/youtube-unwatched-opener/issues');
  console.log('\n手動で診断を実行する場合は、コンソールで以下を実行:');
  console.log('YouTubeUnwatchedOpener.diagnose()');
}

// highlight.css は manifest.json の content_scripts（document_start）で注入済みのため、
// ここで <link> を追加し直さない（同じCSSの二重読み込みになる）
function initializeHighlighting() {
  updateHighlighting();

  // ハイライト専用Observerは削除 - メインObserverに統合済み
  // 重複実行を防ぐためコメントアウト
}

// ============================================================
// シークバー（下部コントロールバー）常時表示機能
// ============================================================
// 【試行1】CSSのopacity/visibility上書きのみ → YouTube内部が「マウス操作なし」と
// 判定したまま（.ytp-autohideクラスが付いたまま）になり、進捗更新（play-progressの
// scaleXアニメーション）が停止する不具合が発生。
// 【試行2】.ytp-autohideクラス自体をJS側で都度除去する方式に変更 → 表示は常時
// されるようになったが、進捗更新の停止は再発。マウスを動かすと一時的に追いつく
// ことから、YouTube内部の進捗再計算はDOM classではなく「直近にmousemoveイベントが
// 発生したか」という内部状態（操作中フラグ）をトリガーにしていると判明。
// 【現在の実装】.ytp-autohideクラスの除去に加えて、動画再生中は定期的に微小な
// mousemoveイベントをプレイヤーへ疑似発行し、YouTube自身に「操作中」と認識させ
// 続けることで、内部の進捗更新ロジックを正常に動作させ続ける。
function attachPersistentSeekBarObserver(player) {
  if (!player || player.dataset.yuoAutohideObserved) {
    return;
  }
  player.dataset.yuoAutohideObserved = 'true';

  const removeAutohide = () => {
    if (player.classList.contains('ytp-autohide')) {
      player.classList.remove('ytp-autohide');
    }
  };

  removeAutohide();

  const observer = new MutationObserver(removeAutohide);
  observer.observe(player, { attributes: true, attributeFilter: ['class'] });
}

// 動画再生中、YouTube自身の「操作中」判定を維持するため微小なmousemoveを疑似発行する
function startSeekBarKeepAlive() {
  let toggle = false;
  setInterval(() => {
    if (document.hidden) {
      return;
    }
    const video = document.querySelector('video.html5-main-video');
    if (!video || video.paused || video.ended) {
      return;
    }

    const player = document.querySelector('.html5-video-player');
    if (!player) {
      return;
    }

    const rect = player.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return;
    }

    // シークバーのホバープレビューを誘発しないよう、動画中央付近の座標をわずかに揺らす
    toggle = !toggle;
    const x = rect.left + rect.width / 2 + (toggle ? 1 : -1);
    const y = rect.top + rect.height / 2 + (toggle ? 1 : -1);

    const mouseMoveEvent = new MouseEvent('mousemove', {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y
    });
    player.dispatchEvent(mouseMoveEvent);
  }, 800);
}

function initializePersistentSeekBar() {
  document.querySelectorAll('.html5-video-player').forEach(attachPersistentSeekBarObserver);

  // SPA遷移やミニプレイヤー表示など、動的に追加されるプレイヤーに対応
  const bodyObserver = new MutationObserver(() => {
    document.querySelectorAll('.html5-video-player').forEach(attachPersistentSeekBarObserver);
  });
  bodyObserver.observe(document.body, { childList: true, subtree: true });

  startSeekBarKeepAlive();
}

// ============================================================
// 関連動画（おすすめ動画）欄の非表示・通信量削減機能
// ============================================================
// #related はCSS側（highlight.css、document_startで早期注入）で
// display:none にすることで、ブラウザのIntersectionObserverベースの
// サムネイル遅延読み込みを未然に防ぎ、通信量そのものを削減する。
// 加えて、保険としてレンダラー要素自体をDOMから削除し、より確実に
// 通信の発生を防ぐ（プレイリストパネル・ライブチャットは対象外）。
function removeRelatedVideosRenderer() {
  const related = document.querySelector('#related');
  if (!related) {
    return;
  }

  const renderer = related.querySelector('ytd-watch-next-secondary-results-renderer');
  if (renderer && !renderer.dataset.yuoRemoved) {
    renderer.dataset.yuoRemoved = 'true';
    renderer.remove();
    debugLogController.log('[関連動画] レンダラーをDOMから削除しました（通信量削減）');
  }
}

function applyHideRelatedVideos() {
  if (settings.hideRelatedVideos) {
    document.body.classList.add('youtube-unwatched-opener-hide-related');
    removeRelatedVideosRenderer();
  } else {
    document.body.classList.remove('youtube-unwatched-opener-hide-related');
  }
}

function initializeRelatedVideosBlocker() {
  applyHideRelatedVideos();

  // SPA遷移で#relatedが再生成された場合にも対応
  const observer = new MutationObserver(() => {
    if (settings.hideRelatedVideos) {
      removeRelatedVideosRenderer();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

function toggleHighlighting() {
  settings.highlightEnabled = !settings.highlightEnabled;
  browserAPI.storage.sync.set({ highlightEnabled: settings.highlightEnabled });
  updateHighlighting();

  const status = settings.highlightEnabled ? 'ON' : 'OFF';
  console.log(`YouTube未視聴動画オープナー: ハイライト機能を${status}にしました`);
}

// ============================================================
// プレイリストパネル ユーティリティ
// ============================================================

// プレイリストパネルの DOM id
const PANEL_ID = 'youtube-unwatched-opener-playlist-panel';

// パネル状態管理: panel要素 → { originalDialog, syncObserver, bodyObserver }
const playlistPanelState = new WeakMap();

// ダイアログ検索セレクタ
const PLAYLIST_DIALOG_SELECTORS = [
  '.ytContextualSheetLayoutContentContainer',
  '[class*="ytContextualSheetLayoutContentContainer"]',
  'ytd-add-to-playlist-renderer',
  'ytd-popup-container ytd-add-to-playlist-renderer',
  'yt-save-video-to-playlist-modal-view-model',
  '[class*="add-to-playlist"]'
];

// ダイアログの有効性検証
// 「実際のプレイリスト項目（後で見る等）を含むこと」を必須条件とすることで、
// 空のラッパー等を誤って valid と判定しないようにする。
function isValidPlaylistDialog(el) {
  if (!el) return false;
  if (el.offsetWidth === 0 || el.offsetHeight === 0) {
    debugLog('[DEBUG isValidPlaylistDialog] reject: 0サイズ', el.tagName, el.className);
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') {
    debugLog('[DEBUG isValidPlaylistDialog] reject: 非表示', el.tagName, el.className);
    return false;
  }
  const itemSelectors =
    'toggleable-list-item-view-model, yt-list-item-view-model, ytd-playlist-add-to-option-renderer';
  const items = el.querySelectorAll(itemSelectors);
  let hasWatchLater = false;
  for (const item of items) {
    const t = (item.innerText || item.textContent || item.getAttribute('aria-label') || '').toLowerCase();
    if (t.includes('watch later') || t.includes('後で見る') || t.includes('あとで見る')) {
      hasWatchLater = true;
      break;
    }
  }
  debugLog(`[DEBUG isValidPlaylistDialog] ${el.tagName}.${el.className} | itemCount=${items.length} | hasWatchLater=${hasWatchLater} | innerHTML.length=${el.innerHTML.length}`);
  if (!hasWatchLater) return false;
  if (items.length < 3) return false;
  return true;
}

// 表示中のプレイリストダイアログを探す（自パネル内のクローンは除く）
function findOpenPlaylistDialog() {
  const ownPanel = document.getElementById(PANEL_ID);
  for (const sel of PLAYLIST_DIALOG_SELECTORS) {
    for (const el of document.querySelectorAll(sel)) {
      if (!(ownPanel && ownPanel.contains(el)) && isValidPlaylistDialog(el)) return el;
    }
  }
  return null;
}

// パネル表示用のクローンを生成しスタイルを適用
function buildStyledClone(originalDialog) {
  const clone = originalDialog.cloneNode(true);
  clone.style.position = 'static';
  clone.style.top = 'auto';
  clone.style.left = 'auto';
  clone.style.zIndex = 'auto';
  clone.style.transform = 'none';
  clone.style.margin = '0';
  clone.style.maxHeight = '640px';
  clone.style.background = 'var(--yt-spec-base-background)';
  clone.style.border = '1px solid var(--yt-spec-10-percent-layer)';
  clone.style.borderRadius = '8px';
  clone.style.boxShadow = 'none';
  clone.style.opacity = '1';
  clone.style.pointerEvents = 'auto';
  clone.querySelectorAll('[autofocus]').forEach(el => el.removeAttribute('autofocus'));
  const closeBtn = clone.querySelector(
    '#close-button, button[aria-label*="閉じる"], button[aria-label*="Close"]'
  );
  if (closeBtn) closeBtn.style.display = 'none';
  return clone;
}

// クローン内クリックをオリジナルダイアログの対応要素に転送
// cloneNode(true) でクローンとオリジナルは完全一致の構造を持つため
// querySelectorAll('*') のインデックスで対応要素を特定する
function forwardClickToOriginal(event, originalDialog) {
  const clone = event.currentTarget;
  const clickedEl = event.target;

  // クローン全要素（ルート含む）でインデックスを特定
  const cloneEls = [clone, ...Array.from(clone.querySelectorAll('*'))];
  const idx = cloneEls.indexOf(clickedEl);

  if (idx === -1) return;

  // オリジナルの同インデックス要素をクリック
  const originalEls = [originalDialog, ...Array.from(originalDialog.querySelectorAll('*'))];
  const originalTarget = originalEls[idx];

  if (!originalTarget) return;

  event.preventDefault();
  event.stopPropagation();
  console.log(`[クリック転送] idx=${idx} ${clickedEl.tagName} → ${originalTarget.tagName}`);
  // Shadow DOM 内の対話要素を優先してクリック
  const shadowBtn = originalTarget.shadowRoot &&
    originalTarget.shadowRoot.querySelector('button, [role="checkbox"], input, tp-yt-paper-checkbox, yt-checkbox-shape');
  const childBtn = originalTarget.querySelector('button, [role="checkbox"], input, tp-yt-paper-checkbox, yt-checkbox-shape');
  (shadowBtn || childBtn || originalTarget).click();
}

// ============================================================
// プレイリスト項目の特定（後で見る / BGM など）
// ============================================================
const PLAYLIST_ITEM_SELECTOR =
  'toggleable-list-item-view-model, ytd-playlist-add-to-option-renderer, yt-list-item-view-model';

// 「後で見る」は表示言語によって名前が変わるため、既知の表記のいずれかに一致すれば対象とする
const WATCH_LATER_TARGET = {
  label: '後で見る',
  matches: (title) => ['watch later', '後で見る', 'あとで見る', 'watchlater'].includes(title.toLowerCase())
};

// BGM など、名前で指定するプレイリスト（部分一致だと「BGM作業用」等を誤って操作するため完全一致）
function createNamedPlaylistTarget(name) {
  const normalized = name.trim().toLowerCase();
  return {
    label: name.trim(),
    matches: (title) => title.toLowerCase() === normalized
  };
}

function getBgmPlaylistTarget() {
  return createNamedPlaylistTarget(settings.bgmPlaylistName || DEFAULT_SETTINGS.bgmPlaylistName);
}

// 項目のプレイリスト名を取得する。新UIでは button 内の最初の span[role=text] が名前、次が公開範囲。
// aria-label（「BGM, 非公開, 選択済み」形式）は名前にカンマを含み得るため補助に使う
function getPlaylistItemTitle(item) {
  const titleEl = item.querySelector('span[role="text"], #label');
  if (titleEl && titleEl.textContent.trim()) return titleEl.textContent.trim();
  const labelled = item.querySelector('[aria-pressed], [aria-checked]');
  const ariaLabel = (labelled && labelled.getAttribute('aria-label')) || item.getAttribute('aria-label') || '';
  return ariaLabel.split(',')[0].trim();
}

function findPlaylistItem(dialog, target) {
  for (const item of dialog.querySelectorAll(PLAYLIST_ITEM_SELECTOR)) {
    if (target.matches(getPlaylistItemTitle(item))) return item;
  }
  return null;
}

// 項目をクリックする（Shadow DOM 内のボタン/チェックボックスを優先）
function clickPlaylistItem(item) {
  const controlSelector = 'button, [role="checkbox"], input, tp-yt-paper-checkbox, yt-checkbox-shape';
  const shadowBtn = item.shadowRoot && item.shadowRoot.querySelector(controlSelector);
  const childBtn = item.querySelector(controlSelector);
  (shadowBtn || childBtn || item).click();
}

// 項目の現在の選択状態を判定する（true=追加済み / false=未追加 / null=判定不可）
function getPlaylistItemState(dialog, target) {
  const item = findPlaylistItem(dialog, target);
  if (!item) return null;

  // 新UI（toggleable-list-item-view-model）では選択状態は内側の button[role=menuitem] の
  // aria-pressed / aria-label にあり、途中の yt-list-item-view-model（role=presentation）は
  // 属性を持たない。状態を持つ要素を最優先で探す
  const inner = item.querySelector('[aria-pressed], [aria-checked]') || item.querySelector(
    '[role="checkbox"], input[type="checkbox"], tp-yt-paper-checkbox, yt-checkbox-shape, yt-list-item-view-model, button'
  ) || item;
  const ariaChecked = inner.getAttribute('aria-checked') ?? item.getAttribute('aria-checked');
  if (ariaChecked === 'true') return true;
  if (ariaChecked === 'false') return false;

  const ariaPressed = inner.getAttribute('aria-pressed') ?? item.getAttribute('aria-pressed');
  if (ariaPressed === 'true') return true;
  if (ariaPressed === 'false') return false;

  // 新UI（Material 3）は aria-label 内の文言で選択状態を表す
  // 例: "Watch later, 非公開, 選択されていません" / "..., 選択済み"
  const ariaLabel = (item.getAttribute('aria-label') || inner.getAttribute('aria-label') || '').toLowerCase();
  if (ariaLabel.includes('選択されていません') || ariaLabel.includes('not selected') || ariaLabel.includes('unselected')) {
    return false;
  }
  if (ariaLabel.includes('選択済み') || ariaLabel.includes('selected')) return true;

  // 旧UI（ytd-playlist-add-to-option-renderer）は checked プロパティを持つ
  if ('checked' in inner) return !!inner.checked;

  return null;
}

// 「後で見る」項目の現在の選択状態（パネルヘッダーの表示用）
function getWatchLaterItemState(originalDialog) {
  return getPlaylistItemState(originalDialog, WATCH_LATER_TARGET);
}

// パネルヘッダーの「後で見る」ステータス表示を更新
function updateWatchLaterStatusBadge(panel, originalDialog) {
  const badge = panel.querySelector('#playlist-panel-watchlater-status');
  if (!badge) return;
  // r キーでの切り替え中は「処理中」表示を維持し、反映前の古い状態で上書きしない
  if (panel._playlistBusy) return;
  const state = getWatchLaterItemState(originalDialog);
  if (state === true) {
    badge.textContent = '後で見るに追加済み';
    badge.className = 'watchlater-status added';
  } else if (state === false) {
    badge.textContent = '後で見るに未追加';
    badge.className = 'watchlater-status not-added';
  } else {
    badge.textContent = '';
    badge.className = 'watchlater-status';
  }
}

// オリジナルダイアログの変化を監視してクローンを自動更新
function setupCloneSync(panel, originalDialog) {
  const container = panel.querySelector('.playlist-dialog-container');
  let syncTimeout = null;
  const doSync = () => {
    if (!document.contains(panel) || !document.contains(originalDialog)) {
      debugLog(`[DEBUG doSync] スキップ panelInDoc=${document.contains(panel)} origInDoc=${document.contains(originalDialog)}`);
      return;
    }
    updateWatchLaterStatusBadge(panel, originalDialog);
    const newClone = buildStyledClone(originalDialog);
    newClone.addEventListener('click', (e) => forwardClickToOriginal(e, originalDialog));
    container.innerHTML = '';
    container.appendChild(newClone);
  };
  const syncObserver = new MutationObserver(() => {
    if (syncTimeout) clearTimeout(syncTimeout);
    syncTimeout = setTimeout(doSync, 50);
  });
  // 新UI（Material 3）は選択状態を aria-pressed / aria-label で表すため、それらも監視する
  syncObserver.observe(originalDialog, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-checked', 'aria-pressed', 'aria-label', 'checked', 'class']
  });
  // オリジナルが DOM から消えた場合は再取得
  // また、パネル表示中に別の保存ボタン操作で新ダイアログが出現した場合も捕捉する
  const bodyObserver = new MutationObserver((mutations) => {
    // オリジナルが DOM から消えた場合
    if (!document.contains(originalDialog)) {
      bodyObserver.disconnect();
      syncObserver.disconnect();
      if (document.contains(panel)) embedPlaylistDialog(panel);
      return;
    }
    // 新しいプレイリストダイアログが出現した場合（保存ボタン再クリック等）
    for (const mutation of mutations) {
      for (const addedNode of mutation.addedNodes) {
        if (addedNode.nodeType !== 1) continue;
        for (const sel of PLAYLIST_DIALOG_SELECTORS) {
          const candidates = (addedNode.matches && addedNode.matches(sel))
            ? [addedNode]
            : Array.from(addedNode.querySelectorAll ? addedNode.querySelectorAll(sel) : []);
          for (const el of candidates) {
            // 自パネル内のクローン要素は誤検知除外
            if (el !== originalDialog && !panel.contains(el) && isValidPlaylistDialog(el)) {
              console.log('[INFO] プレイリストパネル: 新しいダイアログを検出、切り替えます');
              bodyObserver.disconnect();
              syncObserver.disconnect();
              mountDialogClone(panel, el);
              return;
            }
          }
        }
      }
    }
  });
  bodyObserver.observe(document.body, { childList: true, subtree: true });
  return { syncObserver, bodyObserver, resync: doSync };
}

// クローンをパネルにマウント。オリジナルは元の DOM 位置のままオフスクリーンに保持
// (DOM 移動すると Polymer の disconnectedCallback/connectedCallback が発火し
//  内部バインディングがリセットされてクリックが機能しなくなるため移動しない)
function mountDialogClone(panel, originalDialog) {
  const container = panel.querySelector('.playlist-dialog-container');
  // オリジナルを元の位置のままオフスクリーンに隠す
  // pointer-events は設定しない（none にするとカスタム要素の内部クリック処理が阻害される）
  originalDialog.style.position = 'fixed';
  originalDialog.style.left = '-9999px';
  originalDialog.style.top = '-9999px';
  originalDialog.style.opacity = '0';
  // 親のポップアップコンテナも非表示にする（tp-yt-paper-dialog 等が残ると可視ポップアップになる）
  // visibility: hidden でレイアウトを維持しつつ非表示にする（display:none は Polymer を壊す可能性）
  const dialogWrapper = originalDialog.closest(
    'tp-yt-paper-dialog, yt-sheet-view-model, tp-yt-iron-dropdown'
  );
  if (dialogWrapper && dialogWrapper !== originalDialog) {
    dialogWrapper.style.visibility = 'hidden';
    dialogWrapper.style.pointerEvents = 'none';
  }
  // オーバーレイ（背景暗転）を削除、以降追加されるものも即時削除するObserverを起動
  document.querySelectorAll('tp-yt-iron-overlay-backdrop, iron-overlay-backdrop, .scrim')
    .forEach(el => el.remove());
  const backdropObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        const tag = node.tagName.toLowerCase();
        if (tag === 'tp-yt-iron-overlay-backdrop' || tag === 'iron-overlay-backdrop' ||
            (node.classList && node.classList.contains('scrim'))) {
          node.style.display = 'none';
        }
      }
    }
  });
  backdropObserver.observe(document.body, { childList: true });
  // クローンを生成してパネルにマウント
  const clone = buildStyledClone(originalDialog);
  clone.addEventListener('click', (e) => forwardClickToOriginal(e, originalDialog));
  debugLog(`[DEBUG mountDialogClone] container.innerHTML='' 実行直前 children=${container.children.length}`);
  container.innerHTML = '';
  debugLog(`[DEBUG mountDialogClone] container.innerHTML='' 実行直後 children=${container.children.length}`);
  container.appendChild(clone);
  debugLog(`[DEBUG mountDialogClone] appendChild 直後 children=${container.children.length} firstChild=${container.firstElementChild && container.firstElementChild.tagName}`);
  // 「後で見る」の現在の状態をヘッダーに反映
  updateWatchLaterStatusBadge(panel, originalDialog);
  // 同期機構を開始して状態を保存
  const { syncObserver, bodyObserver, resync } = setupCloneSync(panel, originalDialog);
  playlistPanelState.set(panel, { originalDialog, dialogWrapper: dialogWrapper || null, backdropObserver, syncObserver, bodyObserver, resync });
  // フォーカスを元の要素に戻す
  setTimeout(() => {
    if (savedFocusBeforePlaylistPanel && document.contains(savedFocusBeforePlaylistPanel)) {
      savedFocusBeforePlaylistPanel.focus();
    } else {
      document.body.focus();
    }
    savedFocusBeforePlaylistPanel = null;
  }, 0);
  console.log('[SUCCESS] プレイリストパネル: クローンのマウントが完了しました');
}

// YouTube の保存ダイアログを閉じ、パネルが付けたスタイルを外す
// 閉じるボタンが無いダイアログは外側のクリックで閉じる（close() メソッドは隔離ワールドから見えない）
function closePlaylistDialog(dialog, wrapper = null) {
  const closeBtn = dialog.querySelector(
    '#close-button button, button[aria-label*="閉じる"], button[aria-label*="Close"], button[aria-label*="Cancel"]'
  );
  if (closeBtn) closeBtn.click();
  else document.body.click();
  // YouTube が残す max-height なども次に開く時にサイズ0のままになる原因になるため、丸ごと外す
  dialog.removeAttribute('style');
  // ラッパーの display: none は YouTube が閉じた状態を表すので残す
  if (wrapper) {
    wrapper.style.removeProperty('visibility');
    wrapper.style.removeProperty('pointer-events');
  }
}

// パネル削除時のクリーンアップ（Observer 停止・オリジナルを閉じる）
function teardownPlaylistPanel(panel) {
  if (panel._fallbackObserver) {
    panel._fallbackObserver.disconnect();
    panel._fallbackObserver = null;
  }
  const state = playlistPanelState.get(panel);
  if (!state) return;
  const { originalDialog, dialogWrapper, backdropObserver, syncObserver, bodyObserver } = state;
  if (syncObserver) syncObserver.disconnect();
  if (bodyObserver) bodyObserver.disconnect();
  if (backdropObserver) backdropObserver.disconnect();
  if (originalDialog && document.contains(originalDialog)) closePlaylistDialog(originalDialog, dialogWrapper);
  playlistPanelState.delete(panel);
}

function removePlaylistPanel(panel) {
  teardownPlaylistPanel(panel);
  if (panel._layoutObserver) panel._layoutObserver.disconnect();
  panel.remove();
}

// 動画ページの右列。一覧ページにも #secondary があり、画面遷移の後も隠れて残るため、動画ページのものに限る
function findWatchSecondary() {
  return document.querySelector('ytd-watch-flexy #secondary');
}

// パネルを右列の先頭に置く。幅が狭い1列表示では YouTube が右列ごと隠すため、動画の題名と説明の下に置く。
// 右列が固定パネルの表示では #secondary が動画の上まで広がるため、その内側の #secondary-inner に置く
function placePlaylistPanel(panel) {
  const metadata = document.querySelector('ytd-watch-flexy[is-single-column] #below ytd-watch-metadata');
  const secondary = document.querySelector('ytd-watch-flexy[using-fixed-panel] #secondary-inner') || findWatchSecondary();
  if (metadata) {
    if (metadata.nextElementSibling === panel) return;
    metadata.after(panel);
  } else {
    if (!secondary || panel.parentElement === secondary) return;
    secondary.prepend(panel);
  }
  // 移動するとクローン内のカスタム要素が中身を失うため、写し直す
  const state = playlistPanelState.get(panel);
  if (state) state.resync();
}

// ボタンが実際に画面上に表示されているか確認
function isButtonVisible(button) {
  if (!button) return false;
  if (button.offsetWidth === 0 && button.offsetHeight === 0) return false;
  // 対応ブラウザ（Chrome 121+ / Firefox 125+）では祖先を辿る getComputedStyle の繰り返しを避ける。
  // opacityProperty は祖先の opacity まで見てしまい（自動非表示中のプレイヤー操作部など）
  // 従来の判定とずれるため使わず、自要素の opacity のみ個別に確認する
  if (typeof button.checkVisibility === 'function') {
    if (window.getComputedStyle(button).opacity === '0') return false;
    return button.checkVisibility({ visibilityProperty: true });
  }
  const style = window.getComputedStyle(button);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  // 祖先要素が非表示でないか確認
  let el = button.parentElement;
  while (el && el !== document.body) {
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    el = el.parentElement;
  }
  return true;
}

// 直接表示の保存ボタンを検索（可視状態のもののみ）
function findDirectSaveButton() {
  const selectors = [
    // 新しいYouTube UI（yt-button-shape / yt-button-view-model）
    'ytd-watch-metadata #actions yt-button-shape button[aria-label*="Save"]',
    'ytd-watch-metadata #actions yt-button-shape button[aria-label*="保存"]',
    'ytd-watch-metadata #actions yt-button-view-model button[aria-label*="Save"]',
    'ytd-watch-metadata #actions yt-button-view-model button[aria-label*="保存"]',
    // 従来のUI
    '#actions button[aria-label*="Watch later"]',
    '#actions button[aria-label*="Save"]',
    '#actions button[aria-label*="保存"]',
    '#top-level-buttons button[aria-label*="Watch later"]',
    '#top-level-buttons button[aria-label*="Save"]',
    '#top-level-buttons button[aria-label*="保存"]',
    'ytd-button-renderer button[aria-label*="Watch later"]',
    'ytd-button-renderer button[aria-label*="Save"]',
    'ytd-button-renderer button[aria-label*="保存"]',
    // フォールバック
    'button[aria-label*="Watch later"]',
    'button[aria-label*="Save"]',
    'button[aria-label*="保存"]'
  ];
  for (const selector of selectors) {
    for (const button of document.querySelectorAll(selector)) {
      const label = (button.getAttribute('aria-label') || '').toLowerCase();
      if (label.includes('保存') || label.includes('save') ||
          label.includes('watch later') || label.includes('watchlater')) {
        if (isButtonVisible(button)) return button;
      }
    }
  }
  return null;
}

// 「その他の操作」メニューボタンを検索（可視状態のもののみ）
function findPlaylistMenuButton() {
  const selectors = [
    // 新しいYouTube UI（yt-button-shape）
    'ytd-watch-metadata #actions yt-button-shape button[aria-label*="その他"]',
    'ytd-watch-metadata #actions yt-button-shape button[aria-label*="More"]',
    'ytd-watch-metadata #actions yt-button-view-model button[aria-label*="その他"]',
    'ytd-watch-metadata #actions yt-button-view-model button[aria-label*="More"]',
    // 従来のUI
    '#actions button[aria-label*="その他"]',
    '#actions button[aria-label*="More"]',
    '#top-level-buttons button[aria-label*="その他"]',
    '#top-level-buttons button[aria-label*="More"]',
    'button[aria-label*="その他の操作"]',
    'button[aria-label*="More actions"]',
    'ytd-button-renderer button[aria-label*="その他"]',
    'ytd-button-renderer button[aria-label*="More"]',
    // フォールバック: #actionsの最後のボタン（三点リーダーは通常最後）
    'ytd-watch-metadata #actions ytd-menu-renderer button'
  ];
  for (const selector of selectors) {
    for (const button of document.querySelectorAll(selector)) {
      const label = (button.getAttribute('aria-label') || '').toLowerCase();
      if (label.includes('その他') || label.includes('more')) {
        if (isButtonVisible(button)) return button;
      }
    }
  }
  // セレクターでaria-labelが空のメニューボタンもフォールバックとして試みる
  const menuRenderer = document.querySelector('ytd-watch-metadata #actions ytd-menu-renderer');
  if (menuRenderer) {
    const btn = menuRenderer.querySelector('button');
    if (btn && isButtonVisible(btn)) return btn;
  }
  return null;
}

// 「…」メニューの中の保存項目を検索（表示中のポップアップだけを対象にする）
const SAVE_MENU_ITEM_SELECTOR = [
  'ytd-menu-service-item-renderer',
  'ytd-menu-navigation-item-renderer',
  'yt-list-item-view-model',
  'tp-yt-paper-item'
].map(tag => `ytd-popup-container ${tag}`).join(', ');

function findSaveMenuItem() {
  const names = ['保存', 'save', '再生リストに保存', 'save to playlist'];
  let partial = null;
  for (const item of document.querySelectorAll(SAVE_MENU_ITEM_SELECTOR)) {
    // 保存ダイアログの中のプレイリスト名（「後で見る」など）はメニュー項目ではない
    if (item.closest('toggleable-list-item-view-model')) continue;
    const text = (item.textContent || item.getAttribute('aria-label') || '').trim().toLowerCase();
    const isExact = names.includes(text);
    if (!isExact && !/保存|save|watch ?later/.test(text)) continue;
    if (!isButtonVisible(item)) continue;
    if (isExact) return item;
    partial = partial || item;
  }
  return partial;
}

// 動画ページの操作ボタンが videoId の動画のものになるまで待つ
// 画面遷移では URL が先に変わり、保存ボタンは前の動画のまま残る。ytd-watch-metadata の
// video-id はボタンの中身と同時に切り替わるため、これで見分ける
const WATCH_VIDEO_ID_FALLBACK_MS = 10000;

function waitForWatchActions(videoId, isCurrent) {
  const startedAt = Date.now();
  return waitForCondition(() => {
    const metadata = document.querySelector('ytd-watch-flexy:not([hidden]) ytd-watch-metadata');
    if (!metadata || !metadata.querySelector('#actions button[aria-label]')) return null;
    const shownId = metadata.getAttribute('video-id');
    if (shownId) return shownId === videoId ? metadata : null;
    return Date.now() - startedAt >= WATCH_VIDEO_ID_FALLBACK_MS ? metadata : null;
  }, { isCancelled: () => !isCurrent(), label: '動画の操作ボタン' });
}

// 今の動画の保存ダイアログを開く操作をする
// （幅が足りない時や操作ボタンが多い動画では、保存は「…」メニューの中にある）
async function clickSaveButton(isCurrent) {
  const directBtn = findDirectSaveButton();
  if (directBtn) {
    console.log(`[INFO] 保存ダイアログ: 直接保存ボタンをクリック (aria-label: "${directBtn.getAttribute('aria-label')}")`);
    directBtn.click();
    return;
  }

  let item = findSaveMenuItem();
  if (!item) {
    const menuBtn = findPlaylistMenuButton();
    if (!menuBtn) throw new Error('保存ボタンもメニューボタンも見つかりませんでした');
    menuBtn.click();
    try {
      item = await waitForCondition(findSaveMenuItem, {
        timeout: 3000, isCancelled: () => !isCurrent(), label: 'メニュー内の保存項目'
      });
    } catch (err) {
      document.body.click();
      throw err;
    }
  }
  console.log('[INFO] 保存ダイアログ: メニュー内の保存項目をクリック');
  (item.querySelector('tp-yt-paper-item, button') || item).click();
}

// 保存ボタンを押してからダイアログが開くまでの Promise
let dialogOpening = null;

// 今の動画の保存ボタンを押してよい状態になるまで待つ
async function waitForSaveReady(videoId, isCurrent) {
  await waitForWatchActions(videoId, isCurrent);
  // 前の動画で押した保存の応答は、移動した後にも届いてダイアログを開く。
  // 今の動画の一覧と取り違えないよう、それを閉じ終えてから押す
  while (dialogOpening) await dialogOpening.catch(() => {});
  // 閉じる操作の直後はまだ表示中なので、消えるまで待たないと次に開くダイアログと取り違える
  await waitForCondition(() => !findOpenPlaylistDialog(), {
    timeout: 2000, isCancelled: () => !isCurrent(), label: '前のダイアログが閉じる'
  }).catch(() => {});
  if (!isCurrent()) throw new Error('cancelled');
}

// 保存ボタンをクリックしてプレイリストダイアログを取得して返す
async function findAndClickSaveButton(videoId, isCurrent) {
  await waitForSaveReady(videoId, isCurrent);

  savedFocusBeforePlaylistPanel = document.activeElement;
  const opening = clickSaveButton(isCurrent)
    .then(() => waitForCondition(findOpenPlaylistDialog, { timeout: 8000, label: 'プレイリストダイアログ' }))
    .then((dialog) => {
      if (isCurrent()) return dialog;
      closePlaylistDialog(dialog);
      throw new Error('cancelled');
    })
    .finally(() => {
      dialogOpening = null;
    });
  dialogOpening = opening;
  return opening;
}

// エラー表示と再試行ボタン、フォールバック Observer の設定
function showPanelError(panel, message) {
  const badge = panel.querySelector('#playlist-panel-watchlater-status');
  if (badge) {
    badge.textContent = '';
    badge.className = 'watchlater-status';
  }
  const container = panel.querySelector('.playlist-dialog-container');
  container.innerHTML = `
    <div class="error-message">
      ${message}
      <button class="retry-button" id="playlist-retry-btn">再試行</button>
    </div>
  `;
  const retryBtn = container.querySelector('#playlist-retry-btn');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => embedPlaylistDialog(panel));
  }
  // ユーザーが手動で保存ボタンをクリックした場合のフォールバック
  if (panel._fallbackObserver) panel._fallbackObserver.disconnect();
  const fallbackObserver = new MutationObserver(() => {
    for (const sel of PLAYLIST_DIALOG_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        if (isValidPlaylistDialog(el)) {
          fallbackObserver.disconnect();
          panel._fallbackObserver = null;
          mountDialogClone(panel, el);
          return;
        }
      }
    }
  });
  fallbackObserver.observe(document.body, { childList: true, subtree: true });
  panel._fallbackObserver = fallbackObserver;
}

// パネルが無い場合の共通ダイアログ操作（保存ボタンで開いたダイアログ内の対象項目を切り替えて閉じる）
function handlePlaylistDialog(target) {
  console.log(`[ダイアログ操作] ${target.label} の切り替えを開始`);
  const savedFocus = document.activeElement;

  const dialogSelector =
    'ytd-add-to-playlist-renderer, ' +
    'tp-yt-paper-dialog, ' +
    '[role="dialog"], ' +
    '#dialog, ' +
    '.ytContextualSheetLayoutContentContainer';

  return waitForCondition(() => Array.from(document.querySelectorAll(dialogSelector)).find(
    (el) => el.offsetWidth > 0 && el.offsetHeight > 0 && !!findPlaylistItem(el, target)
  ), { timeout: 5000, label: '保存ダイアログ' })
  .then(dialog => {
    const item = findPlaylistItem(dialog, target);
    clickPlaylistItem(item);
    console.log(`[ダイアログ操作] ${target.label} をトグル: <${item.tagName}>`);

    const closeBtn = dialog.querySelector('#close-button, button[aria-label*="Close"], button[aria-label*="閉じる"]');
    if (closeBtn) closeBtn.click();
    else document.body.click();

    if (savedFocus && document.contains(savedFocus)) savedFocus.focus();
    return true;
  })
  .catch(() => {
    console.log(`[ダイアログ操作] ダイアログ内に ${target.label} が見つかりません（タイムアウト）`);
    return false;
  });
}

// プレイリストへの追加/削除は YouTube の edit_playlist API で行われ、実測でサーバー応答に
// 約0.9〜1.5秒かかる（クライアント側では短縮できない）。またパネルが保持するオフスクリーンの
// ダイアログは、クリック後も YouTube 内部の選択状態・aria 属性が更新されない。
// そのため、押下直後に「処理中」を表示し、edit_playlist の通信完了を Resource Timing で検知して
// 結果を表示したうえで、完了後にダイアログを取り直して次の操作に備える。
// （通信完了前に取り直すと反映前の状態が返り、次の操作で削除ではなく追加が再送される）
const PLAYLIST_EDIT_REQUEST_PATTERN = /\/youtubei\/v1\/browse\/edit_playlist/;

function waitForPlaylistEditRequest(since, timeout = 8000) {
  return new Promise((resolve) => {
    const isTarget = (entry) => PLAYLIST_EDIT_REQUEST_PATTERN.test(entry.name) && entry.startTime >= since - 50;
    let observer = null;
    let timer = null;
    const finish = (entry) => {
      if (observer) observer.disconnect();
      clearTimeout(timer);
      if (!entry) {
        resolve(null);
        return;
      }
      // responseStatus は Chrome 109+。未対応環境では成否不明として成功扱いにする
      const status = typeof entry.responseStatus === 'number' ? entry.responseStatus : 0;
      resolve({ status, ok: status === 0 || (status >= 200 && status < 400), duration: entry.duration });
    };
    try {
      observer = new PerformanceObserver((list) => {
        const entry = list.getEntries().find(isTarget);
        if (entry) finish(entry);
      });
      observer.observe({ type: 'resource' });
    } catch (e) {
      debugLog('[プレイリスト切り替え] PerformanceObserver を利用できません', e && e.message);
    }
    timer = setTimeout(() => finish(null), timeout);
  });
}

function getPlaylistMessages(target, expected) {
  const name = target.label;
  if (expected === true) return { pending: `${name}に追加中…`, done: `${name}に追加しました` };
  if (expected === false) return { pending: `${name}から削除中…`, done: `${name}から削除しました` };
  return { pending: `${name}を更新中…`, done: `${name}を更新しました` };
}

// 処理状況を右上のトーストと（設定が有効なら）画面中央の両方に出す
function notifyPlaylistStatus(message, type, duration, { fresh = false } = {}) {
  if (fresh) {
    toastController.show(message, type, duration);
  } else {
    toastController.update(message, type, duration);
  }
  if (settings.centerToastEnabled) {
    // 中央は動画に重なるため、完了・エラー表示は短めに消す
    centerToastController.show(message, type, type === 'pending' ? duration : Math.min(duration, 1500));
  }
}

function setPlaylistBusy(panel, busy, pendingText = '') {
  panel._playlistBusy = busy;
  panel.classList.toggle('playlist-busy', busy);
  if (!busy) return;
  const badge = panel.querySelector('#playlist-panel-watchlater-status');
  if (badge) {
    badge.textContent = pendingText;
    badge.className = 'watchlater-status pending';
  }
}

// プレイリストの切り替え後の「処理中」表示と完了処理
// expected: 切り替え後に期待する状態（true=追加 / false=削除 / null=不明）
// completion: 完了を知らせる Promise（{ ok, status, duration } / 確認できなければ null）。
//   省略時は edit_playlist の通信を Resource Timing で待つ（r / b キー）。
//   見終わった動画の自動削除はメインワールドから届く結果を渡す（同じ表示・同じ後処理を通す）
// 実行中の切り替えの数。パネルが無い時はこれで順番待ちさせ、r キーの完了の確かめ（Resource Timing）に
// 別の操作（自動削除など）の通信が紛れ込まないようにする
let playlistTogglesInFlight = 0;
const afterPlaylistToggles = [];

function runAfterPlaylistToggles(entry) {
  if (!afterPlaylistToggles.some(e => e.key === entry.key)) afterPlaylistToggles.push(entry);
}

function trackPlaylistToggle(panel, target, expected, completion = null) {
  const since = performance.now();
  const messages = getPlaylistMessages(target, expected);
  notifyPlaylistStatus(messages.pending, 'pending', 10000, { fresh: true });
  if (panel) setPlaylistBusy(panel, true, messages.pending);
  playlistTogglesInFlight++;

  (completion || waitForPlaylistEditRequest(since)).then((result) => {
    if (!result) {
      notifyPlaylistStatus(`${target.label}の更新を確認できませんでした`, 'warning', 3000);
    } else if (result.ok) {
      notifyPlaylistStatus(messages.done, 'success', 2000);
      debugLog(`[プレイリスト切り替え] edit_playlist 完了 (${Math.round(result.duration)}ms)`);
    } else {
      notifyPlaylistStatus(`${target.label}の更新に失敗しました（HTTP ${result.status}）`, 'error', 4000);
    }
    if (panel && document.contains(panel)) {
      // 完了後の取り直しが終わるまで処理中表示を維持し、埋め込み完了時に実際の状態で確定させる
      embedPlaylistDialog(panel, { keepCurrentContent: true });
    }
    endPlaylistToggle();
  });
}

function endPlaylistToggle() {
  playlistTogglesInFlight = Math.max(0, playlistTogglesInFlight - 1);
  if (playlistTogglesInFlight === 0) {
    afterPlaylistToggles.splice(0).forEach(entry => entry.run());
  }
}

// 埋め込み完了（または失敗）時に、処理中表示を解除して実際の状態を表示する
function finishPlaylistBusy(panel) {
  if (!panel._playlistBusy) return;
  setPlaylistBusy(panel, false);
  const state = playlistPanelState.get(panel);
  if (state && document.contains(state.originalDialog)) {
    updateWatchLaterStatusBadge(panel, state.originalDialog);
  } else {
    const badge = panel.querySelector('#playlist-panel-watchlater-status');
    if (badge) {
      badge.textContent = '';
      badge.className = 'watchlater-status';
    }
  }
}

// 処理中に押されたキーを、前の操作の完了後に1件ずつ実行する
// （待ち行列にはキーで押したターゲットと、見終わった動画の自動削除 { label, run } が入る）
function runNextPendingToggle(panel) {
  const queue = panel._pendingToggles;
  if (!queue || queue.length === 0) return;
  const next = queue.shift();
  if (typeof next.run === 'function') next.run();
  else togglePlaylist(next);
}

function togglePlaylist(target) {
  console.log(`[プレイリスト切り替え] ${target.label} の切り替えを開始`);

  // 1. プレイリストパネルがある場合はオリジナルダイアログを直接操作
  // 画面遷移の直後は前の動画のパネルが残っていることがあるため、今の動画のものにしてから操作する
  updatePlaylistPanelForNewVideo();
  const playlistPanel = document.getElementById(PANEL_ID);
  // パネルが無い時も、前の切り替え（自動削除を含む）が完了するまで待つ
  if (!playlistPanel && playlistTogglesInFlight > 0) {
    runAfterPlaylistToggles({ key: `toggle:${target.label}`, run: () => togglePlaylist(target) });
    console.log(`[プレイリスト切り替え] 処理中のため、完了後に ${target.label} を切り替えます`);
    notifyPlaylistStatus(`前の操作の完了後に${target.label}を切り替えます`, 'pending', 10000);
    return;
  }
  if (playlistPanel) {
    // パネルがダイアログを取得し直している最中や、直前の切り替えが完了していない間は、
    // 完了後にトグルする。古いダイアログのままクリックすると、YouTube 内部の
    // 状態が更新されていないため削除のつもりが追加の再送になる。
    // 同じプレイリストへの連打は1回にまとめる
    if (playlistPanel._isEmbedding || playlistPanel._playlistBusy) {
      const queue = playlistPanel._pendingToggles || (playlistPanel._pendingToggles = []);
      if (!queue.some(t => t.label === target.label && typeof t.run !== 'function')) queue.push(target);
      console.log(`[プレイリスト切り替え] 処理中のため、完了後に ${target.label} を切り替えます`);
      notifyPlaylistStatus(`前の操作の完了後に${target.label}を切り替えます`, 'pending', 10000);
      return;
    }
    const state = playlistPanelState.get(playlistPanel);
    if (state && state.originalDialog && document.contains(state.originalDialog)) {
      const item = findPlaylistItem(state.originalDialog, target);
      if (item) {
        console.log(`[プレイリスト切り替え] オリジナルダイアログの項目をクリック: ${item.tagName}`);
        const stateBeforeClick = getPlaylistItemState(state.originalDialog, target);
        clickPlaylistItem(item);
        trackPlaylistToggle(playlistPanel, target, stateBeforeClick === null ? null : !stateBeforeClick);
        return;
      }
      // ダイアログは取得できているのに項目が無い = その名前のプレイリストが存在しない
      console.log(`[プレイリスト切り替え] ダイアログ内に ${target.label} が見つかりませんでした`);
      notifyPlaylistStatus(`「${target.label}」プレイリストが見つかりません`, 'error', 3000, { fresh: true });
      runNextPendingToggle(playlistPanel);
      return;
    }
    console.log('[プレイリスト切り替え] パネルはあるがオリジナルダイアログへの参照がありません');
  }

  // 2. 保存ボタン（畳まれていれば「…」メニューの中の保存）からダイアログを開いて切り替える
  const videoId = getCurrentVideoId();
  playlistTogglesInFlight++;
  notifyPlaylistStatus(`${target.label}を更新中…`, 'pending', 10000, { fresh: true });
  const isCurrent = () => getCurrentVideoId() === videoId;
  waitForSaveReady(videoId, isCurrent)
    .then(() => clickSaveButton(isCurrent))
    .then(() => toggleInOpenedDialog(target))
    .catch((err) => {
      console.log('[プレイリスト切り替え]', err.message);
      notifyPlaylistStatus('保存ボタンが見つかりませんでした', 'error', 3000);
    })
    .then(endPlaylistToggle);
}

// パネルを経由せず、保存ボタンで開いたダイアログで切り替える
function toggleInOpenedDialog(target) {
  return handlePlaylistDialog(target).then((toggled) => {
    if (toggled) {
      trackPlaylistToggle(document.getElementById(PANEL_ID), target, null);
    } else {
      notifyPlaylistStatus(`「${target.label}」プレイリストが見つかりません`, 'error', 3000, { fresh: true });
    }
  });
}

function createPlaylistPanel() {
  if (!settings.showPlaylistPanel || (!window.location.pathname.startsWith('/watch') && !window.location.pathname.startsWith('/shorts')) || window.location.pathname === '/') {
    return;
  }

  // バックグラウンドタブでは遅延させる
  if (document.visibilityState === 'hidden') {
    document.addEventListener('visibilitychange', function handleVisibilityChange() {
      if (document.visibilityState === 'visible') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        setTimeout(() => {
          createPlaylistPanel();
        }, 500);
      }
    });
    return;
  }

  const videoId = getCurrentVideoId();
  const existingPanel = document.getElementById(PANEL_ID);
  if (existingPanel) {
    if (existingPanel._videoId === videoId) return;
    removePlaylistPanel(existingPanel);
  }

  if (!findWatchSecondary()) {
    console.log('[ERROR] プレイリストパネル: 動画ページの右列が見つかりません。パネル作成を中止します。');
    return;
  }
  const panel = document.createElement('div');
  panel.id = PANEL_ID;
  panel._videoId = videoId;
  panel.innerHTML = `
    <div class="panel-header">
      <div class="panel-header-titles">
        <h3>プレイリストに保存</h3>
        <span id="playlist-panel-watchlater-status" class="watchlater-status"></span>
      </div>
      <button id="toggle-playlist-panel" aria-label="プレイリストパネルを閉じる">×</button>
    </div>
    <div class="panel-content">
      <div class="playlist-dialog-container">
        <div class="loading">プレイリストダイアログを読み込み中...</div>
      </div>
    </div>
  `;
  
  placePlaylistPanel(panel);
  panel._layoutObserver = new MutationObserver(() => placePlaylistPanel(panel));
  panel._layoutObserver.observe(document.querySelector('ytd-watch-flexy'), {
    attributes: true,
    attributeFilter: ['is-single-column', 'using-fixed-panel']
  });

  const toggleButton = document.getElementById('toggle-playlist-panel');
  if (toggleButton) {
    toggleButton.addEventListener('click', () => {
      removePlaylistPanel(panel);
      document.body.focus();
    });
  }

  embedPlaylistDialog(panel);
}

async function embedPlaylistDialog(panel, options = {}) {
  if (panel._isEmbedding) return;
  // 動画が変わった、またはパネルが閉じられたら、この埋め込みは途中でやめる
  const videoId = panel._videoId;
  const isCurrent = () => document.contains(panel) && getCurrentVideoId() === videoId;
  if (!isCurrent()) return;
  panel._isEmbedding = true;

  const container = panel.querySelector('.playlist-dialog-container');

  teardownPlaylistPanel(panel);

  // keepCurrentContent: 既に埋め込み済みのクローンを残したまま、新しいダイアログ取得後に
  // mountDialogClone で原子的に差し替える（r キー後の再 embed で空状態を見せないため）。
  // 直下の最初の子要素が loading/error 用の div でないならクローンが mount 済みとみなす。
  const firstChild = container.firstElementChild;
  const hasMountedClone = !!firstChild
    && !firstChild.classList.contains('loading')
    && !firstChild.classList.contains('error-message');
  const keepCurrent = !!options.keepCurrentContent && hasMountedClone;
  if (!keepCurrent) {
    container.innerHTML = '<div class="loading">プレイリストを読み込み中...</div>';
  }

  // バックグラウンドタブでは処理をスキップ
  if (document.visibilityState === 'hidden') {
    if (!keepCurrent) {
      container.innerHTML = '<div class="loading">タブがアクティブになったらプレイリストが読み込まれます</div>';
    }
    // フラグを戻しておかないと、表示時の再呼び出しが冒頭のガードで弾かれる
    panel._isEmbedding = false;
    document.addEventListener('visibilitychange', function onVisible() {
      if (document.visibilityState === 'visible') {
        document.removeEventListener('visibilitychange', onVisible);
        setTimeout(() => embedPlaylistDialog(panel, options), 1000);
      }
    });
    return;
  }

  console.log('[INFO] プレイリストパネル: ダイアログ埋め込み処理を開始');

  let retryScheduled = false;
  try {
    const originalDialog = await findAndClickSaveButton(videoId, isCurrent);
    mountDialogClone(panel, originalDialog);
  } catch (err) {
    if (!isCurrent()) return;
    console.log('[ERROR] プレイリストパネル:', err.message);
    if (settings.debugMode) {
      [...PLAYLIST_DIALOG_SELECTORS, 'ytd-popup-container', 'tp-yt-paper-dialog', 'yt-sheet-vm'].forEach(sel => {
        const els = document.querySelectorAll(sel);
        if (els.length > 0) {
          console.log(`[DEBUG] ヒット (${sel}):`, Array.from(els).map(el => ({
            tag: el.tagName,
            visible: el.offsetWidth > 0 && el.offsetHeight > 0,
            display: window.getComputedStyle(el).display,
            children: el.children.length
          })));
        }
      });
    }

    // 前回のクローズ時にダイアログへ残留したインラインスタイル（max-height 等）が
    // 原因でサイズ0のまま開けないことがある。対象候補の style を除去したうえで
    // 1 回だけ自動的に再試行する（動画を連続で切り替えた場合に発生しやすい）。
    const retryCount = options.retryCount || 0;
    if (retryCount < 1) {
      for (const sel of PLAYLIST_DIALOG_SELECTORS) {
        document.querySelectorAll(sel).forEach(el => {
          if (!panel.contains(el)) el.removeAttribute('style');
        });
      }
      retryScheduled = true;
      panel._isEmbedding = false;
      setTimeout(() => embedPlaylistDialog(panel, { ...options, retryCount: retryCount + 1 }), 500);
      return;
    }

    // keepCurrent 時は既存クローンを残してエラーを上書きしない
    if (!keepCurrent) {
      showPanelError(panel, 'プレイリストダイアログが見つかりませんでした<br><small>保存ボタンをクリックするか、再試行してください</small>');
    }
  } finally {
    panel._isEmbedding = false;
    if (!retryScheduled) finishPlaylistBusy(panel);
    // 読み込み中に押されたキーを、埋め込み完了（または最終的な失敗）後に1件ずつ処理する
    if (!retryScheduled && isCurrent()) {
      runNextPendingToggle(panel);
    }
  }
}

// ショート動画のURLリダイレクト機能
function initializeShortsRedirect() {
  let oldHref = document.location.href;
  
  // 初回チェック
  if (window.location.href.indexOf('youtube.com/shorts') > -1) {
    const newUrl = window.location.toString().replace('/shorts/', '/watch?v=');
    console.log(`ショート動画をリダイレクト: ${window.location.href} → ${newUrl}`);
    window.location.replace(newUrl);
    return;
  }
  
  // URL変更を監視
  const shortsRedirectObserver = new MutationObserver(() => {
    if (oldHref !== document.location.href) {
      oldHref = document.location.href;
      console.log('URL変更を検出:', oldHref);
      
      // ショート動画ページの場合はリダイレクト
      if (window.location.href.indexOf('youtube.com/shorts') > -1) {
        const newUrl = window.location.toString().replace('/shorts/', '/watch?v=');
        console.log(`ショート動画をリダイレクト: ${window.location.href} → ${newUrl}`);
        window.location.replace(newUrl);
        return;
      }
      
      updatePlaylistPanelForNewVideo();
    }
  });
  
  shortsRedirectObserver.observe(document.body, {
    childList: true,
    subtree: true
  });
}


// analyzeYouTubeStructure 関数は削除（大量ログ出力の原因のため）

// ショート動画リスト表示関連の関数群は削除
// - findShortsVideos
// - injectShortsListViewCSS
// - convertShortsToListView
// - convertSingleShortToListView

function interceptShortsLinks() {
  // クリックイベントでリンクを変換（キャプチャフェーズで処理）
  document.addEventListener('click', function(event) {
    const link = event.target.closest('a[href*="/shorts/"]');
    if (link) {
      const originalUrl = link.href;
      const videoIdMatch = originalUrl.match(/\/shorts\/([^?&]+)/);
      
      if (videoIdMatch) {
        const videoId = videoIdMatch[1];
        const newUrl = `https://www.youtube.com/watch?v=${videoId}`;
        
        // イベントをキャンセルして独自の処理を実行
        event.preventDefault();
        event.stopPropagation();
        
        // 新しいURLで直接移動
        if (event.ctrlKey || event.metaKey || event.button === 1) {
          // 新しいタブで開く
          window.open(newUrl, '_blank');
        } else {
          // 同じタブで開く
          window.location.href = newUrl;
        }
      }
    }
  }, true);
  
  function convertExistingShortsLinks() {
    
    const shortsLinks = document.querySelectorAll('a[href*="/shorts/"]:not([data-converted])');
    const convertedVideos = new Set();
    
    shortsLinks.forEach(link => {
      const originalUrl = link.href;
      const videoIdMatch = originalUrl.match(/\/shorts\/([^?&]+)/);
      
      if (videoIdMatch) {
        const videoId = videoIdMatch[1];
        const newUrl = `https://www.youtube.com/watch?v=${videoId}`;
        
        // hrefだけでなく、data-*属性も更新
        link.href = newUrl;
        link.setAttribute('href', newUrl);
        if (link.hasAttribute('data-sessionlink')) {
          const sessionLink = link.getAttribute('data-sessionlink');
          link.setAttribute('data-sessionlink', sessionLink.replace(/\/shorts\//, '/watch?v='));
        }
        link.setAttribute('data-converted', 'true');
        
        convertedVideos.add(videoId);
      }
    });
  }
  
  // 初回変換
  setTimeout(convertExistingShortsLinks, 2000);
  
  // 動的に追加されるリンクを監視
  const linkObserver = new MutationObserver((mutations) => {
    let hasNewLinks = false;
    mutations.forEach((mutation) => {
      mutation.addedNodes.forEach((node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.matches('a[href*="/shorts/"]:not([data-converted])') || node.querySelector('a[href*="/shorts/"]:not([data-converted])')) {
            hasNewLinks = true;
          }
        }
      });
    });
    
    if (hasNewLinks) {
      setTimeout(convertExistingShortsLinks, 100);
    }
  });
  
  linkObserver.observe(document.body, {
    childList: true,
    subtree: true
  });
}

browserAPI.storage.sync.get(DEFAULT_SETTINGS).then((result) => {
  settings = result;
  initializeHighlighting();
  initializePersistentSeekBar();
  initializeRelatedVideosBlocker();
  interceptShortsLinks();
  initializeShortsRedirect();
  injectQualityEnforcerScript();
  injectVolumeNormalizerScript();
  injectWatchLaterAutoRemoveScript();

  requestPlaylistPanel();

  // さらに遅延して追加チェック
  setTimeout(() => {
    if (settings.showPlaylistPanel &&
        (window.location.pathname.startsWith('/watch') || window.location.pathname.startsWith('/shorts')) &&
        !document.getElementById('youtube-unwatched-opener-playlist-panel')) {
      initializeVideoPageFeatures();
    }
  }, 5000);
});

browserAPI.storage.onChanged.addListener((changes) => {
  for (let key in changes) {
    settings[key] = changes[key].newValue;
  }
  if (changes.highlightEnabled) {
    updateHighlighting();
  }
  if (changes.highQualityEnabled) {
    publishQualitySetting();
    if (settings.highQualityEnabled) {
      document.dispatchEvent(new Event('yt-navigate-start')); // 再生中の動画にも反映する
    }
  }
  if (changes.volumeNormalizeEnabled || changes.volumeTargetLufs ||
      changes.volumeVoiceEmphasis || changes.volumeOverlayEnabled) {
    publishVolumeNormalizerSettings();
  }
  if (changes.watchLaterAutoRemoveEnabled || changes.watchLaterAutoRemovePercent ||
      changes.watchLaterAutoRemoveMode || changes.debugMode) {
    publishWatchLaterAutoRemoveSettings();
  }
  if (changes.showPlaylistPanel) {
    if (settings.showPlaylistPanel) {
      // 動画ページの場合のみパネルを作成
      if ((window.location.pathname.startsWith('/watch') || window.location.pathname.startsWith('/shorts')) &&
          window.location.pathname !== '/') {
        setTimeout(() => {
          initializeVideoPageFeatures();
        }, 500);
      }
    } else {
      const panel = document.getElementById(PANEL_ID);
      if (panel) {
        removePlaylistPanel(panel);
      }
    }
  }
});

let currentVideoId = '';

function getCurrentVideoId() {
  const urlParams = new URLSearchParams(window.location.search);
  return urlParams.get('v') || '';
}

function updatePlaylistPanelForNewVideo() {
  const newVideoId = getCurrentVideoId();
  const existingPanel = document.getElementById(PANEL_ID);
  if (existingPanel && existingPanel._videoId !== newVideoId) removePlaylistPanel(existingPanel);

  if (newVideoId !== currentVideoId) {
    currentVideoId = newVideoId;

    // 新しい動画用のプレイリストパネルを作成
    if ((window.location.pathname.startsWith('/watch') || window.location.pathname.startsWith('/shorts')) &&
        settings.showPlaylistPanel && window.location.pathname !== '/') {
      requestPlaylistPanel();
    }

  }
}

// SPA遷移（登録チャンネルページへの出入り）を検知したときのハイライト状態リセット
// 遷移前ページで判定・キャッシュされた未視聴/視聴済み状態が、DOM要素の使い回しにより
// 遷移後のページにそのまま残ってしまうのを防ぐため、URL変更のたびにキャッシュを破棄し、
// 登録チャンネルページであれば監視オブザーバーを（再）起動して再判定させる
function handleUrlChangeForHighlighting() {
  resetSimpleHighlightCache();

  if (isSubscriptionsFeedPage()) {
    startSimpleHighlightObserver();
    updateHighlighting();
  } else if (simpleHighlightObserver) {
    simpleHighlightObserver.disconnect();
    removeVideoCountOverlay();
  }
}

// デバウンス機能付きMutationObserver
let observerTimeout = null;
let lastObserverRun = 0;
let observerRunCount = 0;

const observer = new MutationObserver(() => {
  const now = Date.now();
  observerRunCount++;
  
  // 短時間での連続実行を制限（1秒間に最大2回まで）
  if (now - lastObserverRun < 500) {
    if (observerTimeout) {
      clearTimeout(observerTimeout);
    }
    observerTimeout = setTimeout(() => {
      performObserverTasks();
      lastObserverRun = Date.now();
    }, 1000);
    return;
  }
  
  performObserverTasks();
  lastObserverRun = now;
});

// ハイライト更新のデバウンス制御
let highlightUpdateTimeout = null;
let lastHighlightUpdate = 0;

function performObserverTasks() {
  // ハイライト更新の頻度制限（1秒間に最大1回）
  if (settings.highlightEnabled) {
    const now = Date.now();
    if (now - lastHighlightUpdate > 1000) {
      // 直ちに実行
      updateHighlighting();
      lastHighlightUpdate = now;
    } else {
      // デバウンス処理
      if (highlightUpdateTimeout) {
        clearTimeout(highlightUpdateTimeout);
      }
      highlightUpdateTimeout = setTimeout(() => {
        updateHighlighting();
        lastHighlightUpdate = Date.now();
      }, 1000);
    }
  }
  
  // 動画の変更を監視（頻度を制限）
  updatePlaylistPanelForNewVideo();
  
}

observer.observe(document.body, {
  childList: true,
  subtree: true
});

// URLの変更も監視（履歴API使用時）
window.addEventListener('popstate', updatePlaylistPanelForNewVideo);
window.addEventListener('pushstate', updatePlaylistPanelForNewVideo);
window.addEventListener('replacestate', updatePlaylistPanelForNewVideo);
window.addEventListener('popstate', () => setTimeout(handleUrlChangeForHighlighting, 300));

// Toast通知機能
const toastController = {
  currentToast: null,
  hideTimer: null,

  icons: {
    success: '✅',
    info: 'ℹ️',
    warning: '⚠️',
    error: '❌'
  },

  // 表示中のToastの種類・文言・表示時間を差し替える（pending はアイコンの代わりにスピナーを出す）
  render: function(toast, message, type, duration) {
    toast.className = `youtube-unwatched-opener-toast ${type}${toast.classList.contains('show') ? ' show' : ''}`;
    const icon = toast.querySelector('.toast-icon');
    icon.textContent = type === 'pending' ? '' : (this.icons[type] || '📱');
    icon.classList.toggle('toast-spinner', type === 'pending');
    toast.querySelector('.toast-message').textContent = message;

    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (this.currentToast === toast) {
        this.hide();
      }
    }, duration);
    debugLogController.log(`[Toast] ${type}: ${message}`);
  },

  show: function(message, type = 'info', duration = 3000) {
    // 既存のToastを削除
    if (this.currentToast) {
      this.currentToast.remove();
    }

    const toast = document.createElement('div');
    toast.id = 'youtube-unwatched-opener-toast';
    toast.innerHTML = '<span class="toast-icon"></span><span class="toast-message"></span>';
    document.body.appendChild(toast);
    this.currentToast = toast;
    this.render(toast, message, type, duration);

    // アニメーション表示
    setTimeout(() => {
      toast.classList.add('show');
    }, 10);
  },

  // 表示中のToastがあれば作り直さずに内容だけ更新する（処理中→完了の切り替えでスライドし直さない）
  update: function(message, type = 'info', duration = 3000) {
    // 非表示アニメーション中のものは再利用せず新しく出す
    if (this.currentToast && document.contains(this.currentToast) && !this.currentToast.dataset.hiding) {
      this.render(this.currentToast, message, type, duration);
    } else {
      this.show(message, type, duration);
    }
  },

  hide: function() {
    if (this.currentToast) {
      const toast = this.currentToast;
      toast.dataset.hiding = 'true';
      toast.classList.remove('show');
      setTimeout(() => {
        if (this.currentToast === toast) {
          toast.remove();
          this.currentToast = null;
        }
      }, 300);
    }
  }
};

// 動画中央の処理状況表示（プレイリスト操作用）
// 表示中のプレイヤー要素の中に置き、動画の中央に重ねる。全画面時もプレイヤーは全画面要素内にあるためそのまま見える
// プレイヤーが見つからない場合は画面中央に出す（全画面中は document.body の子が描画されないため全画面要素の中に置く）
const centerToastController = {
  element: null,
  hideTimer: null,

  ensureElement: function() {
    if (!this.element) {
      const el = document.createElement('div');
      el.id = 'youtube-unwatched-opener-center-toast';
      el.setAttribute('role', 'status');
      el.innerHTML = '<span class="center-toast-icon"></span><span class="center-toast-message"></span>';
      this.element = el;
    }
    const player = this.findVisiblePlayer();
    const host = player || document.fullscreenElement || document.body;
    this.element.classList.toggle('in-player', !!player);
    if (this.element.parentNode !== host) host.appendChild(this.element);
    return this.element;
  },

  findVisiblePlayer: function() {
    for (const player of document.querySelectorAll('#movie_player, .html5-video-player')) {
      if (player.checkVisibility() && player.clientWidth > 0) return player;
    }
    return null;
  },

  show: function(message, type = 'info', duration = 1500) {
    const el = this.ensureElement();
    el.className = `${type} show${el.classList.contains('in-player') ? ' in-player' : ''}`;
    el.querySelector('.center-toast-message').textContent = message;
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.hide(), duration);
  },

  hide: function() {
    if (this.element) this.element.classList.remove('show');
  }
};

// 視聴履歴記録機能
let watchHistoryTimer = null;
let lastWatchedUrl = null;

function recordVideoWatchHistory() {
  // 視聴ページかどうかをチェック
  if (!window.location.pathname.startsWith('/watch')) {
    return;
  }
  
  const currentUrl = window.location.href;
  
  // 同じ動画の場合はスキップ
  if (lastWatchedUrl === currentUrl) {
    return;
  }
  
  // 既存のタイマーをクリア
  if (watchHistoryTimer) {
    clearTimeout(watchHistoryTimer);
  }
  
  // 新しいURLを記録
  lastWatchedUrl = currentUrl;
  
  // 一定時間後に履歴に追加（実際に視聴開始したと判定）
  watchHistoryTimer = setTimeout(() => {
    const videoId = watchHistoryManager.extractVideoId(currentUrl);
    if (videoId) {
      watchHistoryManager.addToHistory(currentUrl);
      debugLogController.log(`[視聴記録] 動画視聴を記録: ${videoId}`);
    }
  }, 5000); // 5秒後に履歴に追加（実際の視聴開始と判定）
}

// 動画プレイヤーの優先画質設定（1440pがあれば1440p、なければ1080pを優先）は
// quality-preference.js（document_start・localStorage操作）と
// quality-enforcer.js（メインワールドへ注入・プレイヤーAPI直接操作）が担う。
// #movie_player の getAvailableQualityLevels 等はYouTube本体がメインワールドで
// DOM要素に直接生やしたプロパティのため、コンテンツスクリプトの隔離ワールドからは
// 参照できない（isolated world制約）。そのため本体ロジックは main world 注入側に置く。
function publishQualitySetting() {
  document.documentElement.setAttribute('data-youtube-unwatched-opener-quality', settings.highQualityEnabled ? '1' : '0');
}

function injectQualityEnforcerScript() {
  publishQualitySetting();
  if (document.getElementById('youtube-unwatched-opener-quality-enforcer')) {
    return;
  }
  const script = document.createElement('script');
  script.id = 'youtube-unwatched-opener-quality-enforcer';
  script.src = browserAPI.runtime.getURL('quality-enforcer.js');
  script.onload = function() {
    this.remove(); // スクリプト自体はグローバルスコープで実行継続するため要素は不要
  };
  (document.head || document.documentElement).appendChild(script);
}

// 再生音量の平滑化（volume-normalizer.js）もプレイヤーの getVolume() 等を参照するため
// メインワールドに注入する。設定は隔離ワールドとメインワールドで共有されるDOM属性経由で渡す
function publishVolumeNormalizerSettings() {
  document.documentElement.setAttribute('data-youtube-unwatched-opener-volume', JSON.stringify({
    enabled: !!settings.volumeNormalizeEnabled,
    targetLufs: Number(settings.volumeTargetLufs),
    voiceEmphasis: settings.volumeVoiceEmphasis !== false,
    showOverlay: !!settings.volumeOverlayEnabled
  }));
  document.dispatchEvent(new Event('youtube-unwatched-opener:volume-settings'));
}

function injectVolumeNormalizerScript() {
  publishVolumeNormalizerSettings();
  if (document.getElementById('youtube-unwatched-opener-volume-normalizer')) {
    return;
  }
  const script = document.createElement('script');
  script.id = 'youtube-unwatched-opener-volume-normalizer';
  script.src = browserAPI.runtime.getURL('volume-normalizer.js');
  script.onload = function() {
    this.remove();
  };
  (document.head || document.documentElement).appendChild(script);
}

// 見終わった動画の「後で見る」からの自動削除（watch-later-progress.js + watch-later-auto-remove.js）。
// プレイヤーAPI（getVideoData 等）と ytcfg（ログイン中のセッション情報）がメインワールドにしか無いため、
// 判定と削除はメインワールドに注入したスクリプトで行い、結果だけをイベントで受け取って表示する
function publishWatchLaterAutoRemoveSettings() {
  document.documentElement.setAttribute('data-youtube-unwatched-opener-watch-later', JSON.stringify({
    enabled: !!settings.watchLaterAutoRemoveEnabled,
    percent: Number(settings.watchLaterAutoRemovePercent),
    mode: settings.watchLaterAutoRemoveMode,
    debug: !!settings.debugMode
  }));
  document.dispatchEvent(new Event('youtube-unwatched-opener:watch-later-settings'));
}

function injectMainWorldScript(id, file) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.id = id;
    script.src = browserAPI.runtime.getURL(file);
    script.onload = function() {
      this.remove();
      resolve();
    };
    script.onerror = () => reject(new Error(`${file} を読み込めませんでした`));
    (document.head || document.documentElement).appendChild(script);
  });
}

function injectWatchLaterAutoRemoveScript() {
  publishWatchLaterAutoRemoveSettings();
  if (document.documentElement.dataset.youtubeUnwatchedOpenerWatchLaterInjected) return;
  document.documentElement.dataset.youtubeUnwatchedOpenerWatchLaterInjected = '1';
  // 判定ロジックを先に読み込み、続けて本体を読み込む
  injectMainWorldScript('youtube-unwatched-opener-watch-later-progress', 'watch-later-progress.js')
    .then(() => injectMainWorldScript('youtube-unwatched-opener-watch-later-auto-remove', 'watch-later-auto-remove.js'))
    .catch((err) => console.log('[後で見る自動削除]', err.message));
}

// 見終わった動画を外す流れ（メインワールド ⇔ content.js）:
//   1. メインワールドが後で見るに入っていることを確かめ、type: 'ready' を送って合図を待つ
//   2. content.js は r キーと同じ順番待ち（パネルの待ち行列／実行中の切り替えの完了待ち）に並べ、
//      順番が来たら trackPlaylistToggle() で r キーと同じ処理中表示を出してから「go」を返す
//   3. メインワールドが edit_playlist を送り、type: 'result' で結果を返す → r キーと同じ完了表示・パネルの取り直し
// r キーの操作と通信が重ならないため、r キーの完了の確かめ（Resource Timing）が自動削除の通信を取り違えない
const WATCH_LATER_AUTO_REMOVE_EVENT = 'youtube-unwatched-opener:watch-later-auto-remove';
const WATCH_LATER_AUTO_REMOVE_GO_EVENT = 'youtube-unwatched-opener:watch-later-auto-remove-go';
const AUTO_REMOVE_RESULT_TIMEOUT_MS = 15000;
const autoRemovalCompletions = new Map(); // requestId → 完了を知らせる resolve

function requestAutoRemoval(detail) {
  // 別の動画に移っていたら、その動画のパネルには表示しない
  const panel = getCurrentVideoId() === detail.videoId ? document.getElementById(PANEL_ID) : null;
  if (panel && (panel._isEmbedding || panel._playlistBusy)) {
    const queue = panel._pendingToggles || (panel._pendingToggles = []);
    if (!queue.some(t => t.requestId === detail.requestId)) {
      queue.push({ label: WATCH_LATER_TARGET.label, requestId: detail.requestId, run: () => requestAutoRemoval(detail) });
    }
    return;
  }
  if (playlistTogglesInFlight > 0) {
    runAfterPlaylistToggles({ key: `auto:${detail.requestId}`, run: () => requestAutoRemoval(detail) });
    return;
  }
  startAutoRemoval(panel, detail);
}

// パネルが保持する保存ダイアログで、後で見るに入っている状態の項目（r キーと同じ方法で外せる時だけ返す）
function findWatchLaterItemToRemove(panel) {
  const state = panel ? playlistPanelState.get(panel) : null;
  const dialog = state && state.originalDialog;
  if (!dialog || !document.contains(dialog)) return null;
  const item = findPlaylistItem(dialog, WATCH_LATER_TARGET);
  return item && getPlaylistItemState(dialog, WATCH_LATER_TARGET) === true ? item : null;
}

function sendAutoRemovalGo(requestId, mode) {
  document.dispatchEvent(new CustomEvent(WATCH_LATER_AUTO_REMOVE_GO_EVENT, {
    detail: JSON.stringify({ requestId, mode })
  }));
}

function startAutoRemoval(panel, detail) {
  // パネルが保存ダイアログを持っていれば、r キーとまったく同じくダイアログの項目をクリックして外す。
  // メインワールドから直接 edit_playlist を送ると、YouTube のページはその変更を知らないため、
  // 直後の取り直し（get_panel）が反映前の「追加済み」を返し、パネルが更新されない（サーバーへの反映に約10秒かかる）
  const item = findWatchLaterItemToRemove(panel);
  if (item) {
    console.log(`[後で見る自動削除] パネルの保存ダイアログで後で見るから削除します (${detail.videoId})`);
    clickPlaylistItem(item);
    trackPlaylistToggle(panel, WATCH_LATER_TARGET, false);
    sendAutoRemovalGo(detail.requestId, 'page');
    return;
  }

  const completion = new Promise((resolve) => {
    autoRemovalCompletions.set(detail.requestId, resolve);
    setTimeout(() => {
      if (autoRemovalCompletions.delete(detail.requestId)) resolve(null);
    }, AUTO_REMOVE_RESULT_TIMEOUT_MS);
  });
  console.log(`[後で見る自動削除] 後で見るから削除します (${detail.videoId})`);
  trackPlaylistToggle(panel, WATCH_LATER_TARGET, false, completion);
  sendAutoRemovalGo(detail.requestId, 'api');
}

function handleAutoRemovalMessage(detail) {
  if (detail.type === 'ready') {
    requestAutoRemoval(detail);
    return;
  }
  if (detail.type === 'synced') {
    // 内部 API で外した変更がサーバーに反映された。取り直して、パネルを実際の状態にする
    const panel = getCurrentVideoId() === detail.videoId ? document.getElementById(PANEL_ID) : null;
    if (panel && !panel._isEmbedding && !panel._playlistBusy) {
      embedPlaylistDialog(panel, { keepCurrentContent: true });
    }
    return;
  }
  console.log(`[後で見る自動削除] ${detail.result} (${detail.videoId}, HTTP ${detail.status})`);
  if (detail.result === 'check-failed') {
    notifyPlaylistStatus(`${WATCH_LATER_TARGET.label}の登録状況を確認できませんでした`, 'warning', 3000, { fresh: true });
    return;
  }
  const resolve = autoRemovalCompletions.get(detail.requestId);
  if (!resolve) return;
  autoRemovalCompletions.delete(detail.requestId);
  resolve({ ok: detail.result === 'removed', status: detail.status, duration: detail.duration || 0 });
}

document.addEventListener(WATCH_LATER_AUTO_REMOVE_EVENT, (event) => {
  let detail = null;
  try {
    detail = JSON.parse(event.detail);
  } catch (e) {
    return;
  }
  if (detail) handleAutoRemovalMessage(detail);
});

// 履歴API操作をフック
const originalPushState = history.pushState;
const originalReplaceState = history.replaceState;

history.pushState = function() {
  originalPushState.apply(history, arguments);
  setTimeout(recordVideoWatchHistory, 50);
  setTimeout(updatePlaylistPanelForNewVideo, 100);
  setTimeout(handleUrlChangeForHighlighting, 300);
};

history.replaceState = function() {
  originalReplaceState.apply(history, arguments);
  setTimeout(recordVideoWatchHistory, 50);
  setTimeout(updatePlaylistPanelForNewVideo, 100);
  setTimeout(handleUrlChangeForHighlighting, 300);
};

// 上記のフックはコンテンツスクリプトの隔離ワールド内の history を差し替えるだけで、
// YouTube 本体（メインワールド）の pushState 呼び出しは捕捉できない。
// SPA 遷移の完了は YouTube 自身が発火する yt-navigate-finish（DOM イベントのため
// 隔離ワールドからも受信可能）で検知し、bodyのMutationObserver任せの遅延検知を避ける
document.addEventListener('yt-navigate-finish', () => {
  recordVideoWatchHistory();
  updatePlaylistPanelForNewVideo();
  handleUrlChangeForHighlighting();
});

// プレイリストパネル表示前のフォーカス保存用
let savedFocusBeforePlaylistPanel = null;

// 動画ページの右列ができるのを待ってパネルを作る（同じ動画への重複した依頼は1回にまとめる）
let requestedPanelVideoId = null;

function requestPlaylistPanel() {
  const videoId = getCurrentVideoId();
  if (!window.location.pathname.startsWith('/watch') || requestedPanelVideoId === videoId) return;
  if (findWatchSecondary()) {
    initializeVideoPageFeatures();
    return;
  }
  requestedPanelVideoId = videoId;
  waitForCondition(findWatchSecondary, {
    isCancelled: () => getCurrentVideoId() !== videoId,
    label: '動画ページの右列'
  })
    .then(() => initializeVideoPageFeatures())
    .catch(() => {})
    .then(() => {
      if (requestedPanelVideoId === videoId) requestedPanelVideoId = null;
    });
}

// 動画ページでの初期化処理を更新
function initializeVideoPageFeatures() {
  if ((window.location.pathname.startsWith('/watch') || window.location.pathname.startsWith('/shorts')) &&
      window.location.pathname !== '/') {
    createPlaylistPanel();
  }
}

console.log('YouTube未視聴動画オープナー: コンテンツスクリプトが読み込まれました');

// グローバルAPIオブジェクト - コンソールからアクセス可能
window.YouTubeUnwatchedOpener = {
  // 診断情報出力
  diagnose: outputYouTubeStructureInfo,
  
  // 設定確認
  getSettings: () => settings,
  
  // ハイライト強制実行
  forceHighlight: updateHighlighting,
  
  // 未視聴動画検索
  findUnwatched: findUnwatchedVideos,
  
  // ログ統計情報表示
  getLogStats: () => {
    console.log('=== デバッグログ統計 ===');
    console.log(`デバッグモード: ${settings.debugMode ? 'ON' : 'OFF'}`);
    console.log(`Observer実行回数: ${observerRunCount}`);
    console.log('メッセージ別ログ統計:');
    debugLogController.lastMessages.forEach((data, message) => {
      console.log(`  "${message.substring(0, 50)}..." : ${data.count}回`);
    });
  },
  
  // ログ統計リセット
  resetLogStats: () => {
    debugLogController.lastMessages.clear();
    observerRunCount = 0;
    console.log('ログ統計をリセットしました');
  },
  
  // バージョン情報
  version: '1.4.1',
  lastUpdated: '2025-09-04'
};

console.log('コンソールからアクセス可能: window.YouTubeUnwatchedOpener');
console.log('診断実行: YouTubeUnwatchedOpener.diagnose()');

// ========== 新しいシンプルなハイライト機能 ==========

function applySimpleHighlighting() {
  if (!settings.highlightEnabled) {
    removeVideoCountOverlay();
    return;
  }

  // 登録チャンネルページ（ショートフィード含む）でのみ動作
  if (!isSubscriptionsFeedPage()) {
    removeVideoCountOverlay();
    return;
  }

  // シンプルなセレクタで動画要素を取得
  const videoElements = document.querySelectorAll('#contents ytd-rich-item-renderer');

  const counts = {
    total: videoElements.length,
    unwatched: 0,
    watched: 0,
    live: 0,
    liveWatched: 0,
    scheduled: 0,
    premiere: 0,
    premiereWatched: 0,
    shortsUnwatched: 0,
    shortsWatched: 0,
    unknown: 0
  };

  videoElements.forEach(videoElement => {
    let status;
    if (videoElement.dataset.simpleHighlightProcessed) {
      // 処理済み要素はキャッシュしたステータスを利用
      status = videoElement.dataset.videoStatus || 'unknown';
    } else {
      status = getSimpleVideoStatus(videoElement);
      applySimpleVideoStyle(videoElement, status);
      videoElement.dataset.simpleHighlightProcessed = 'true';
      videoElement.dataset.videoStatus = status;
    }

    switch (status) {
      case 'unwatched': counts.unwatched++; break;
      case 'watched': counts.watched++; break;
      case 'live': counts.live++; break;
      case 'live-watched': counts.liveWatched++; break;
      case 'scheduled': counts.scheduled++; break;
      case 'premiere': counts.premiere++; break;
      case 'premiere-watched': counts.premiereWatched++; break;
      case 'shorts-unwatched': counts.shortsUnwatched++; break;
      case 'shorts-watched': counts.shortsWatched++; break;
      default: counts.unknown++; break;
    }
  });

  updateVideoCountOverlay(counts);
}

function buildOverlayHTML(counts) {
  const hiddenCount = counts.watched + counts.liveWatched + counts.premiereWatched + counts.shortsWatched;
  const rows = [
    '<div class="yuo-count-title">動画カウント</div>',
    `<div class="yuo-count-row yuo-unwatched"><span>未視聴</span><span>${counts.unwatched}</span></div>`,
  ];
  if (counts.shortsUnwatched > 0) {
    rows.push(`<div class="yuo-count-row yuo-shorts"><span>ショート未視聴</span><span>${counts.shortsUnwatched}</span></div>`);
  }
  if (counts.live > 0) {
    rows.push(`<div class="yuo-count-row yuo-live"><span>ライブ中</span><span>${counts.live}</span></div>`);
  }
  if (counts.premiere > 0) {
    rows.push(`<div class="yuo-count-row yuo-premiere"><span>プレミア</span><span>${counts.premiere}</span></div>`);
  }
  if (counts.scheduled > 0) {
    rows.push(`<div class="yuo-count-row yuo-scheduled"><span>配信予定</span><span>${counts.scheduled}</span></div>`);
  }
  rows.push(`<div class="yuo-count-row yuo-watched"><span>視聴済み</span><span>${hiddenCount}</span></div>`);
  rows.push(`<div class="yuo-count-row yuo-total"><span>総数</span><span>${counts.total}</span></div>`);
  return rows.join('');
}

function applyOverlayPosition(overlay, pos) {
  overlay.style.left = pos.x + 'px';
  overlay.style.top = pos.y + 'px';
}

function attachOverlayDrag(overlay) {
  let dragging = false;
  let startX, startY, origX, origY;

  overlay.addEventListener('mousedown', (e) => {
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    origX = overlay.getBoundingClientRect().left;
    origY = overlay.getBoundingClientRect().top;
    overlay.style.cursor = 'grabbing';
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const newX = Math.max(0, Math.min(window.innerWidth - overlay.offsetWidth, origX + e.clientX - startX));
    const newY = Math.max(0, Math.min(window.innerHeight - overlay.offsetHeight, origY + e.clientY - startY));
    overlay.style.left = newX + 'px';
    overlay.style.top = newY + 'px';
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    overlay.style.cursor = 'grab';
    const pos = {
      x: parseInt(overlay.style.left, 10),
      y: parseInt(overlay.style.top, 10)
    };
    browserAPI.storage.sync.set({ countOverlayPosition: pos });
  });
}

function updateVideoCountOverlay(counts) {
  let overlay = document.getElementById('youtube-unwatched-opener-count-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'youtube-unwatched-opener-count-overlay';
    document.body.appendChild(overlay);
    attachOverlayDrag(overlay);

    // 保存済み位置を復元
    browserAPI.storage.sync.get('countOverlayPosition').then((result) => {
      const pos = result.countOverlayPosition || { x: 10, y: 60 };
      applyOverlayPosition(overlay, pos);
    });
  }

  overlay.innerHTML = buildOverlayHTML(counts);
}

function removeVideoCountOverlay() {
  const overlay = document.getElementById('youtube-unwatched-opener-count-overlay');
  if (overlay) overlay.remove();
}

function getSimpleVideoStatus(videoElement) {
  // ショート動画のチェック（書き換え前と書き換え後の両方に対応）
  const shortsLink = videoElement.querySelector('a[href*="/shorts/"]');
  const convertedShortsLink = videoElement.querySelector('a[data-converted="true"]');
  // /feed/subscriptions/shorts ページは全項目がショート動画だが、
  // リンク自体は最初から /watch?v= 形式（/shorts/ を含まない）のため
  // 上記2つの判定に掛からない。ページ自体で判定する。
  const isSubscriptionsShortsFeed = window.location.pathname.startsWith('/feed/subscriptions/shorts');
  const subscriptionsShortsLink = isSubscriptionsShortsFeed
    ? videoElement.querySelector('a[href*="/watch?v="]')
    : null;

  if (shortsLink || convertedShortsLink || subscriptionsShortsLink) {
    // 視聴履歴でショート動画の視聴状態を判定
    let videoUrl;

    if (shortsLink) {
      // 書き換え前のショートURL
      videoUrl = shortsLink.href;
      debugLogController.log(`[ショート判定] 書き換え前URL検出: ${videoUrl}`);
    } else if (subscriptionsShortsLink) {
      videoUrl = subscriptionsShortsLink.href;
      debugLogController.log(`[ショート判定] 登録チャンネルショートフィードURL検出: ${videoUrl}`);
    } else if (convertedShortsLink) {
      // 書き換え後の通常URL（元はショート動画）
      videoUrl = convertedShortsLink.href;
      debugLogController.log(`[ショート判定] 書き換え後URL検出: ${videoUrl}`);
      
      // 書き換え後URLをショートURLに戻して履歴チェック
      const videoIdMatch = videoUrl.match(/[?&]v=([^&]+)/);
      if (videoIdMatch) {
        const shortsUrl = `https://www.youtube.com/shorts/${videoIdMatch[1]}`;
        debugLogController.log(`[ショート判定] 元ショートURL推定: ${shortsUrl}`);
        
        // 元のショートURLでも履歴をチェック
        if (watchHistoryManager.isUrlWatched(shortsUrl)) {
          debugLogController.log(`[ショート判定] 履歴により視聴済みと判定: ${shortsUrl}`);
          return 'shorts-watched';
        }
      }
    }
    
    const isWatched = watchHistoryManager.isUrlWatched(videoUrl);
    
    if (isWatched) {
      debugLogController.log(`[ショート判定] 履歴により視聴済みと判定: ${videoUrl}`);
      return 'shorts-watched';
    } else {
      debugLogController.log(`[ショート判定] 未視聴ショート動画: ${videoUrl}`);
      return 'shorts-unwatched';
    }
  }
  
  const textContent = videoElement.textContent || '';
  
  // 配信予定をチェック（最優先で判定）
  if (textContent.includes('公開予定') || 
      textContent.includes('配信予定') || 
      textContent.includes('配信スタート') ||
      textContent.includes('に公開予定') ||
      textContent.match(/\d+月\d+日.*\d+:\d+.*公開/)) {
    return 'scheduled';
  }
  
  // プレミア公開をチェック
  if (textContent.includes('プレミア公開') ||
      textContent.includes('プレミア') ||
      textContent.includes('PREMIERE') ||
      textContent.includes('待機中')) {

    // プレミア動画の視聴済みチェック
    const newProgressBarIndicator = videoElement.querySelector('yt-thumbnail-overlay-progress-bar-view-model');
    const progressBar = videoElement.querySelector(
      '.ytd-thumbnail-overlay-resume-playback-renderer, ' +
      '[aria-label*="進行状況"], ' +
      '[aria-label*="再開"], ' +
      '.progress-bar, ' +
      '[class*="progress"]'
    );
    const watchedIndicators = videoElement.querySelector(
      '.ytd-thumbnail-overlay-playback-status-renderer, ' +
      '[aria-label*="視聴済み"], ' +
      '[title*="視聴済み"]'
    );

    // 視聴履歴でのプレミア動画判定を追加
    let isHistoryWatched = false;
    const videoLink = videoElement.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
    if (videoLink) {
      const videoUrl = videoLink.href;
      isHistoryWatched = watchHistoryManager.isUrlWatched(videoUrl);
      if (isHistoryWatched) {
        debugLogController.log(`[プレミア判定] 履歴によりプレミア動画を視聴済みと判定: ${videoUrl}`);
      }
    }

    if (newProgressBarIndicator || progressBar || watchedIndicators || isHistoryWatched) {
      return 'premiere-watched';
    } else {
      return 'premiere';
    }
  }
  
  // ライブ配信をチェック
  if (textContent.includes('ライブ') || textContent.includes('LIVE')) {
    // 現在配信中の場合（視聴者数表示があることで判定）
    if (textContent.includes('人が視聴中') || 
        textContent.match(/\d+\s*(人|viewers?)\s*(が視聴中|watching)/) ||
        textContent.includes('視聴者数')) {
      
      // LIVE中だが視聴済みかどうかをチェック
      const newProgressBarIndicator = videoElement.querySelector('yt-thumbnail-overlay-progress-bar-view-model');
      const progressBar = videoElement.querySelector(
        '.ytd-thumbnail-overlay-resume-playback-renderer, ' +
        '[aria-label*="進行状況"], ' +
        '[aria-label*="再開"], ' +
        '.progress-bar, ' +
        '[class*="progress"]'
      );
      const watchedIndicators = videoElement.querySelector(
        '.ytd-thumbnail-overlay-playback-status-renderer, ' +
        '[aria-label*="視聴済み"], ' +
        '[title*="視聴済み"]'
      );
      
      // 視聴履歴でのLIVE動画判定を追加
      let isHistoryWatched = false;
      const videoLink = videoElement.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
      if (videoLink) {
        const videoUrl = videoLink.href;
        isHistoryWatched = watchHistoryManager.isUrlWatched(videoUrl);
        if (isHistoryWatched) {
          debugLogController.log(`[LIVE判定] 履歴によりLIVE動画を視聴済みと判定: ${videoUrl}`);
        }
      }
      
      if (newProgressBarIndicator || progressBar || watchedIndicators || isHistoryWatched) {
        return 'live-watched';
      } else {
        return 'live';
      }
    }
  }
  
  // 通常動画の時間表示をチェック（MM:SS または H:MM:SS パターン）
  const hasTimeStamp = /\d+:\d+(?::\d+)?/.test(textContent);
  
  if (hasTimeStamp) {
    // 時間表示がある場合は通常動画

    // 視聴履歴での判定を追加（最優先）
    const videoLink = videoElement.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
    if (videoLink) {
      const videoUrl = videoLink.href;
      if (watchHistoryManager.isUrlWatched(videoUrl)) {
        debugLogController.log(`[通常動画判定] 履歴により視聴済みと判定: ${videoUrl}`);
        return 'watched';
      }
    }
    
    // 新しいプログレスバー表示（視聴済み）の確認（最優先）
    const newProgressBarIndicator = videoElement.querySelector('yt-thumbnail-overlay-progress-bar-view-model');
    
    if (newProgressBarIndicator) {
      return 'watched';
    }
    
    // 従来の視聴済み判定
    const progressBar = videoElement.querySelector(
      '.ytd-thumbnail-overlay-resume-playback-renderer, ' +
      '[aria-label*="進行状況"], ' +
      '[aria-label*="再開"], ' +
      '.progress-bar, ' +
      '[class*="progress"]'
    );
    
    // 追加の視聴済み判定要素
    const watchedIndicators = videoElement.querySelector(
      '.ytd-thumbnail-overlay-playback-status-renderer, ' +
      '[aria-label*="視聴済み"], ' +
      '[title*="視聴済み"]'
    );
    
    // 従来の未視聴インジケーター（青い点）の存在チェック
    const legacyUnwatchedIndicator = videoElement.querySelector(
      '.ytd-thumbnail-overlay-time-status-renderer .badge-style-type-simple, ' +
      '.ytd-badge-supported-renderer, ' +
      '[class*="unwatched"]'
    );
    
    if (progressBar || watchedIndicators) {
      return 'watched';
    } else if (legacyUnwatchedIndicator) {
      return 'unwatched';
    } else {
      // プログレスバーも未視聴インジケーターもない場合
      // より厳密に判定するため、追加の要素をチェック
      
      // サムネイル上に再生済みオーバーレイがあるかチェック
      const playedOverlay = videoElement.querySelector(
        '.ytd-thumbnail .ytd-thumbnail-overlay-resume-playback-renderer'
      );
      
      if (playedOverlay) {
        return 'watched';
      } else {
        // デフォルトは未視聴として扱う（保守的判定）
        return 'unwatched';
      }
    }
  }
  
  // 時間表示がない場合はライブ系または特殊動画の可能性
  // より厳密にチェックする
  
  // 最終的にはテキスト内容から判定
  if (textContent.includes('配信') && !textContent.includes('人が視聴中')) {
    return 'scheduled'; // 配信系で視聴中でなければ予定
  }
  
  // どのパターンにも該当しない場合は動画として扱わない（非表示にしない）
  return 'unknown';
}

function applySimpleVideoStyle(videoElement, status) {
  // 既存のハイライトクラスをクリア
  const highlightClasses = [
    'youtube-unwatched-opener-unwatched',
    'youtube-unwatched-opener-live',
    'youtube-unwatched-opener-live-watched',
    'youtube-unwatched-opener-watched',
    'youtube-unwatched-opener-scheduled',
    'youtube-unwatched-opener-premiere',
    'youtube-unwatched-opener-premiere-watched',
    'youtube-unwatched-opener-shorts-unwatched',
    'youtube-unwatched-opener-shorts-watched'
  ];

  videoElement.classList.remove(...highlightClasses);
  videoElement.style.display = ''; // 表示状態をリセット

  switch (status) {
    case 'unwatched':
      videoElement.classList.add('youtube-unwatched-opener-unwatched');
      break;
    case 'live':
      videoElement.classList.add('youtube-unwatched-opener-live');
      break;
    case 'live-watched':
      videoElement.classList.add('youtube-unwatched-opener-live-watched');
      break;
    case 'scheduled':
      videoElement.classList.add('youtube-unwatched-opener-scheduled');
      // 公開予定動画はハイライト表示のみ（非表示にしない）
      break;
    case 'premiere':
      videoElement.classList.add('youtube-unwatched-opener-premiere');
      break;
    case 'premiere-watched':
      videoElement.classList.add('youtube-unwatched-opener-premiere-watched');
      // 視聴済みプレミア動画はハイライト表示のみ（非表示にしない）
      break;
    case 'watched':
      videoElement.classList.add('youtube-unwatched-opener-watched');
      // 視聴済み動画はハイライト表示のみ（非表示にしない）
      break;
    case 'shorts-unwatched':
      videoElement.classList.add('youtube-unwatched-opener-shorts-unwatched');
      break;
    case 'shorts-watched':
      videoElement.classList.add('youtube-unwatched-opener-shorts-watched');
      break;
    case 'shorts':
    case 'unknown':
    default:
      // 判定不能、その他は何もしない（通常表示のまま）
      break;
  }
}

// ページ変更を監視して再実行
let simpleHighlightObserver = null;

// ハイライト判定の処理済みキャッシュを破棄する
// SPA遷移でytd-rich-item-renderer要素が使い回されるケースに対応するため、
// ページ遷移時にも明示的に呼び出す
function resetSimpleHighlightCache() {
  const videoElements = document.querySelectorAll('#contents ytd-rich-item-renderer');
  videoElements.forEach(el => {
    delete el.dataset.simpleHighlightProcessed;
    delete el.dataset.videoStatus;
  });
}

function startSimpleHighlightObserver() {
  if (simpleHighlightObserver) {
    simpleHighlightObserver.disconnect();
  }
  
  simpleHighlightObserver = new MutationObserver((mutations) => {
    // DOM変化時（YouTube側が視聴状態バッジ等を更新した可能性がある）は
    // 変化した動画要素の処理済みキャッシュを破棄し、次回のapplySimpleHighlightingで再判定させる。
    // SPA遷移でytd-rich-item-renderer要素が使い回された場合、古いキャッシュが
    // 残ったままだと視聴済みになった動画が未視聴のまま扱われ続けるため。
    // 全件を破棄すると無限スクロールのたびに全動画を再判定することになるため、
    // 変化のあった動画要素（と追加された動画要素）だけを対象にする
    for (const mutation of mutations) {
      const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
      const item = target && target.closest('ytd-rich-item-renderer');
      if (item) {
        delete item.dataset.simpleHighlightProcessed;
        continue;
      }
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches('ytd-rich-item-renderer')) {
          delete node.dataset.simpleHighlightProcessed;
        } else {
          node.querySelectorAll('ytd-rich-item-renderer').forEach(el => {
            delete el.dataset.simpleHighlightProcessed;
          });
        }
      }
    }

    // 500ms後にハイライト処理を実行（連続実行を防ぐ）
    clearTimeout(window.simpleHighlightTimeout);
    window.simpleHighlightTimeout = setTimeout(applySimpleHighlighting, 500);
  });
  
  const contentsElement = document.querySelector('#contents');
  if (contentsElement) {
    simpleHighlightObserver.observe(contentsElement, {
      childList: true,
      subtree: true
    });
  }
}

// 初期化時にオブザーバーを開始
if (isSubscriptionsFeedPage()) {
  startSimpleHighlightObserver();
}

// 初期化時に視聴履歴記録機能を開始
setTimeout(recordVideoWatchHistory, 1000);