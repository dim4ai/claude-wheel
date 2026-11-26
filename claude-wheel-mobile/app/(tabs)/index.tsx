import { useState, useRef, useEffect } from 'react';
import { useKeepAwake } from 'expo-keep-awake';
import { StyleSheet, TouchableOpacity, View, Text, ActivityIndicator, ScrollView, Switch, Modal, TextInput, Alert, KeyboardAvoidingView, Platform, Keyboard, useWindowDimensions, Linking } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Crypto from 'expo-crypto';
import CryptoJS from 'crypto-js';

// Polyfill CryptoJS random for Hermes (no crypto.getRandomValues)
(CryptoJS.lib.WordArray as any).random = function(nBytes: number) {
  const bytes = Crypto.getRandomBytes(nBytes);
  const words: number[] = [];
  for (let i = 0; i < nBytes; i += 4) {
    words.push(
      ((bytes[i] ?? 0) << 24) | ((bytes[i+1] ?? 0) << 16) |
      ((bytes[i+2] ?? 0) << 8) | (bytes[i+3] ?? 0)
    );
  }
  return CryptoJS.lib.WordArray.create(words, nBytes);
};
import { Audio } from 'expo-av';
import * as FileSystem from 'expo-file-system/legacy';
import { VolumeManager, RINGER_MODE } from 'react-native-volume-manager';
import Slider from '@react-native-community/slider';
import { startBluetoothSco, stopBluetoothSco } from 'bluetooth-sco';
import * as WakeWordDetector from 'wakeword-detector';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Haptics from 'expo-haptics';
import * as Clipboard from 'expo-clipboard';

// ── Constants ────────────────────────────────────────────────────────────────
const APP_VERSION = '1.3.0';
const MIN_SERVER_VERSION = '1.1.2';
// Bigger chunks = fewer TTS requests per response. Bumped up from 100/50 as an
// experiment to see if fewer, larger requests to the proxy trip Microsoft's
// soft-block less often than many small ones in a row — tune empirically.
const TTS_CHUNK_MIN_LEN = 200;
const TTS_CHUNK_FIRST_MIN_LEN = 100;
const semverLt = (a: string, b: string) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i]??0) < (pb[i]??0)) return true; if ((pa[i]??0) > (pb[i]??0)) return false; }
  return false;
};

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => i === 0 ? j : j === 0 ? i : 0)
  );
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i-1] === b[j-1] ? dp[i-1][j-1] : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
  return dp[m][n];
}

function fuzzyIncludes(text: string, phrase: string, maxDist = 1): boolean {
  if (text.includes(phrase)) return true;
  const pLen = phrase.length;
  for (let i = 0; i <= text.length - pLen + maxDist; i++) {
    for (let len = Math.max(1, pLen - maxDist); len <= pLen + maxDist; len++) {
      if (levenshtein(text.slice(i, i + len), phrase) <= maxDist) return true;
    }
  }
  return false;
}
const MAX_MESSAGES = 100;
const TERMINAL_LINES = 10;      // default lines per page in terminal

const LANGUAGES = [
  { code: 'zh', label: '🇨🇳 中文' },
  { code: 'en', label: '🇬🇧 English' },
  { code: 'fr', label: '🇫🇷 Français' },
  { code: 'de', label: '🇩🇪 Deutsch' },
  { code: 'ja', label: '🇯🇵 日本語' },
  { code: 'ru', label: '🇷🇺 Русский' },
  { code: 'es', label: '🇪🇸 Español' },
];

const STORAGE_KEYS = {
  serverUrl:       'setting_server_url',
  serverApiKey:    'setting_server_api_key',
  servers:         'setting_servers',
  currentServerId: 'setting_current_server_id',
  groqApiKey:      'setting_groq_api_key',
  projectsDir:     'setting_projects_dir',
  language:        'setting_language',
  ttsEnabled:      'setting_tts_enabled',
  anchorVadMode:   'setting_anchor_vad_mode',
  wwThreshold:     'setting_ww_threshold',
  wwReferences:    'setting_ww_references',
  wwTriggerWord:   'setting_ww_trigger_word',
  currentSession:  'setting_current_session',
  sessionLocking:  'setting_session_locking',
  hapticOnHang:    'setting_haptic_on_hang',
  hangTimeout:     'setting_hang_timeout',
  pinAttempts:     'pin_attempts',
  hapticStyle:     'setting_haptic_style',
  voiceGender:     'setting_voice_gender',
  lockTimeout:     'setting_lock_timeout',
  fontSize:        'setting_font_size',
  terminalLines:   'setting_terminal_lines',
  openShellSessions: 'setting_open_shell_sessions',
  watchdogEnabled:   'setting_watchdog_enabled',
};


const HAPTIC_OPTIONS = [
  { value: 'none',   label: 'Off' },
  { value: 'light',  label: 'Light' },
  { value: 'medium', label: 'Medium' },
  { value: 'heavy',  label: 'Heavy' },
];
// ────────────────────────────────────────────────────────────────────────────

function KeepAwake() { useKeepAwake(); return null; }

type Message = { role: 'user' | 'claude'; text: string; speechText?: string };
type Status  = 'idle' | 'listening' | 'recording' | 'processing' | 'speaking';
type ServerProfile = { id: string; name: string; url: string; apiKey: string; projectsDir: string };

const PIN_HASH_KEY = 'pin_hash';
const PIN_SALT_KEY = 'pin_salt';

function hashPin(pin: string, salt: string): string {
  return CryptoJS.PBKDF2(pin, salt, { keySize: 256 / 32, iterations: 1000, hasher: CryptoJS.algo.SHA512 }).toString();
}

export default function VoiceScreen() {
  const insets = useSafeAreaInsets();
  const { height: screenHeight, width: screenWidth } = useWindowDimensions();


  // ── PIN state ─────────────────────────────────────────────────────────────
  const [pinMode, setPinMode]       = useState<'loading' | 'setup' | 'enter' | 'unlocked'>('loading');
  const [pinInput, setPinInput]     = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [pinError, setPinError]     = useState('');
  const [pinAttempts, setPinAttempts] = useState(0);
  const MAX_PIN_ATTEMPTS = 5;
  const [pinVisible, setPinVisible]         = useState(false);
  const encryptionKeyRef = useRef<CryptoJS.lib.WordArray | null>(null);

  function deriveKey(pin: string, salt: string): CryptoJS.lib.WordArray {
    return CryptoJS.PBKDF2(pin, salt, { keySize: 256 / 32, iterations: 1000, hasher: CryptoJS.algo.SHA256 });
  }

  function encrypt(data: string): string {
    if (!encryptionKeyRef.current) return data;
    return CryptoJS.AES.encrypt(data, encryptionKeyRef.current.toString()).toString();
  }

  function decrypt(data: string): string {
    if (!encryptionKeyRef.current) return data;
    try {
      return CryptoJS.AES.decrypt(data, encryptionKeyRef.current.toString()).toString(CryptoJS.enc.Utf8);
    } catch {
      return '';
    }
  }
  const [changePinOpen, setChangePinOpen]   = useState(false);
  const [currentPin, setCurrentPin]         = useState('');
  const [newPin, setNewPin]                 = useState('');
  const [newPinConfirm, setNewPinConfirm]   = useState('');
  const [changePinError, setChangePinError] = useState('');
  const [changePinVisible, setChangePinVisible] = useState(false);

  useEffect(() => {
    Promise.all([
      AsyncStorage.getItem(PIN_HASH_KEY),
      AsyncStorage.getItem(STORAGE_KEYS.pinAttempts),
    ]).then(([hash, attempts]) => {
      if (attempts) setPinAttempts(parseInt(attempts) || 0);
      setPinMode(hash ? 'enter' : 'setup');
    });
  }, []);

  async function setupPin() {
    if (pinInput.length < 4) { setPinError('Minimum 4 characters'); return; }
    if (pinInput !== pinConfirm) { setPinError('Passwords do not match'); return; }
    const salt = Array.from(await Crypto.getRandomBytesAsync(16)).map(b => b.toString(16).padStart(2, '0')).join('');
    const hash = hashPin(pinInput, salt);
    await AsyncStorage.setItem(PIN_SALT_KEY, salt);
    await AsyncStorage.setItem(PIN_HASH_KEY, hash);
    encryptionKeyRef.current = deriveKey(pinInput, salt);
    setPinInput(''); setPinConfirm(''); setPinError('');
    lastActivityRef.current = Date.now();
    setPinMode('unlocked');
  }

  async function verifyPin() {
    const [hash, salt] = await Promise.all([
      AsyncStorage.getItem(PIN_HASH_KEY),
      AsyncStorage.getItem(PIN_SALT_KEY),
    ]);
    if (!hash || !salt) { setPinMode('setup'); return; }
    const entered = hashPin(pinInput, salt);
    if (entered === hash) {
      encryptionKeyRef.current = deriveKey(pinInput, salt);
      setPinInput(''); setPinError(''); setPinAttempts(0);
      AsyncStorage.removeItem(STORAGE_KEYS.pinAttempts).catch(() => {});
      lastActivityRef.current = Date.now();
      setPinMode('unlocked');
    } else {
      const attempts = pinAttempts + 1;
      setPinAttempts(attempts);
      setPinInput('');
      if (attempts >= MAX_PIN_ATTEMPTS) {
        await AsyncStorage.clear();
        encryptionKeyRef.current = null;
        setMessages([]);
        setPinAttempts(0);
        setPinError('');
        setPinMode('setup');
      } else {
        await AsyncStorage.setItem(STORAGE_KEYS.pinAttempts, String(attempts));
        setPinError(`Wrong password. Attempts left: ${MAX_PIN_ATTEMPTS - attempts}`);
      }
    }
  }

  async function changePin() {
    const [hash, salt] = await Promise.all([
      AsyncStorage.getItem(PIN_HASH_KEY),
      AsyncStorage.getItem(PIN_SALT_KEY),
    ]);
    if (!hash || !salt) return;
    const currentHash = hashPin(currentPin, salt);
    if (currentHash !== hash) { setChangePinError('Wrong current password'); return; }
    if (newPin.length < 4) { setChangePinError('Minimum 4 characters'); return; }
    if (newPin !== newPinConfirm) { setChangePinError('Passwords do not match'); return; }
    const newSalt = Array.from(await Crypto.getRandomBytesAsync(16)).map(b => b.toString(16).padStart(2, '0')).join('');
    const newHash = hashPin(newPin, newSalt);
    await AsyncStorage.setItem(PIN_SALT_KEY, newSalt);
    await AsyncStorage.setItem(PIN_HASH_KEY, newHash);
    setCurrentPin(''); setNewPin(''); setNewPinConfirm(''); setChangePinError('');
    setChangePinOpen(false);
    Alert.alert('Done', 'Password changed successfully');
  }

  const [status, setStatus]       = useState<Status>('idle');
  const [anchorVadMode, setAnchorVadMode] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(true);
  const [wwTestOpen, setWwTestOpen] = useState(false);
  const [wwSamples, setWwSamples] = useState<number[][]>([]);
  const [wwRecording, setWwRecording] = useState(false);
  const [wwListening, setWwListening] = useState(false);
  const [wwScore, setWwScore] = useState<number | null>(null);
  const [wwLog, setWwLog] = useState<string[]>([]);
  const WW_SAMPLE_COUNT = 5;
  const [wwThreshold, setWwThreshold] = useState(0.65);
  const wwThresholdRef = useRef(0.65);
  const [wwTriggerWord, setWwTriggerWord] = useState('привет');
  const wwTriggerWordRef = useRef('привет');
  const wwPhaseRef = useRef<'waiting' | 'recording'>('waiting');
  const wwCooldownUntilRef = useRef(0);
  const wwRecordingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [error, setError]       = useState('');
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function showError(msg: string) {
    setError(msg);
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    if (msg) errorTimerRef.current = setTimeout(() => setError(''), 5000);
  }

  const [textInput, setTextInput]           = useState('');
  const [currentSession, setCurrentSession] = useState<string>('');
  const [terminalOpen, setTerminalOpen]     = useState(false);
  const [screenLines, setScreenLines]       = useState<string[]>([]);
  const terminalScrollRef  = useRef<any>(null);
  const terminalSavedOffset = useRef<number | null>(null);
  const terminalAtBottom   = useRef(true);
  const [headerH,        setHeaderH]        = useState(80);
  const [terminalToggleH, setTerminalToggleH] = useState(36);
  const [terminalKeysH,  setTerminalKeysH]  = useState(50);
  const [belowTerminalH, setBelowTerminalH] = useState(120);
  const [settingsOpen, setSettingsOpen]     = useState(false);
  const [commandsMenuOpen, setCommandsMenuOpen] = useState(false);
  const [language, setLanguage]             = useState('en');
  const [langOpen, setLangOpen]             = useState(false);
  const [secConnection, setSecConnection]   = useState(false);
  const [secAudio, setSecAudio]             = useState(false);
  const [secLanguage, setSecLanguage]       = useState(false);
  const [secSecurity, setSecSecurity]       = useState(false);
  const [secBehaviour, setSecBehaviour]     = useState(false);
  const [hapticOnHang, setHapticOnHang]     = useState('none');
  const [hangTimeout, setHangTimeout]       = useState(20);
  const [fontSize, setFontSize]             = useState(15);
  const [fontSizeText, setFontSizeText]     = useState('15');
  const [terminalLines, setTerminalLines]   = useState(10);
  const [terminalLinesText, setTerminalLinesText] = useState('10');
  const [hapticOnHangOpen, setHapticOnHangOpen] = useState(false);
  const [lockTimeout, setLockTimeout]       = useState(10);
  const [watchdogEnabled, setWatchdogEnabled] = useState(false);
  const watchdogCalledRef = useRef(false);
  const [sessionLocking, setSessionLocking] = useState(true);
  const lastActivityRef = useRef(Date.now());
  const [hapticStyle, setHapticStyle]       = useState('medium');
  const [hapticOpen, setHapticOpen]         = useState(false);
  const [voiceGender, setVoiceGender]       = useState<'female' | 'male'>('female');
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const keyboardVisibleRef = useRef(false);
  const [currentTime, setCurrentTime] = useState(() => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));

  const [sessionsOpen, setSessionsOpen]       = useState(false);
  const [sessionsExpanded, setSessionsExpanded] = useState(false);
  const [newSessionExpanded, setNewSessionExpanded] = useState(false);
  const [shellSessionsExpanded, setShellSessionsExpanded] = useState(false);
  const [shellSessionsList, setShellSessionsList] = useState<{name: string; running: boolean}[]>([]);
  const [newShellSessionExpanded, setNewShellSessionExpanded] = useState(false);
  const [newShellSessionName, setNewShellSessionName] = useState('');
  const [creatingShellSession, setCreatingShellSession] = useState(false);
  const [sshConnectionsExpanded, setSshConnectionsExpanded] = useState(false);
  const [sshConnections, setSshConnections] = useState<{id: string; name: string; host: string; port: number; user: string; connected: boolean}[]>([]);
  const [connectingSshId, setConnectingSshId] = useState<string | null>(null);
  const [newSshExpanded, setNewSshExpanded] = useState(false);
  const [sshEditId, setSshEditId] = useState<string | null>(null);
  const [sshFormName, setSshFormName] = useState('');
  const [sshFormHost, setSshFormHost] = useState('');
  const [sshFormPort, setSshFormPort] = useState('');
  const [sshFormUser, setSshFormUser] = useState('');
  const [sshFormPassword, setSshFormPassword] = useState('');
  const [savingSsh, setSavingSsh] = useState(false);
  const [testingSsh, setTestingSsh] = useState(false);
  const [sshTestResult, setSshTestResult] = useState<string | null>(null);
  const [openShellSessions, setOpenShellSessions] = useState<string[]>([]);
  const [shellScreens, setShellScreens] = useState<{[name: string]: string}>({});
  const [shellCursors, setShellCursors] = useState<{[name: string]: {x: number, y: number, paneHeight: number, totalLines: number} | null}>({});
  const [shellInputs, setShellInputs] = useState<{[name: string]: string}>({});
  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  const pagerRef = useRef<ScrollView>(null);
  const shellTerminalRefs = useRef<{[name: string]: ScrollView | null}>({});
  const shellKeysScrollRefs = useRef<{[name: string]: ScrollView | null}>({});
  const shellKeysScrolledRef = useRef<{[name: string]: boolean}>({});
  const shellLineCounts = useRef<{[name: string]: number}>({});
  const shellAutoScroll = useRef<{[name: string]: boolean}>({});
  const shellKeyboardRefs = useRef<{[name: string]: TextInput | null}>({});
  const shellPrevInputRef = useRef<{[name: string]: string}>({});
  const [shellModifiers, setShellModifiers] = useState<{[name: string]: {ctrl: boolean, alt: boolean, shift: boolean}}>({});
  const shellModConsumedRef = useRef<{[name: string]: boolean}>({});
  const currentPageIndexRef = useRef(0);
  const openShellSessionsRef = useRef<string[]>([]);
  const [creatingSession, setCreatingSession] = useState(false);
  const [sessionsList, setSessionsList]     = useState<{name: string; dir: string; running: boolean}[]>([]);
  const [newSessionName, setNewSessionName] = useState('');
  const [newSessionDir, setNewSessionDir]   = useState('');
  const [logConversation, setLogConversation] = useState(false);
  const [renameSession, setRenameSession]   = useState<string | null>(null);
  const [renameInput, setRenameInput]       = useState('');
  const [dirEdited, setDirEdited]           = useState(false);
  const [sessionError, setSessionError]     = useState('');
  const [projectMode, setProjectMode]       = useState(false);
  const [folderPickerOpen, setFolderPickerOpen]     = useState(false);
  const [folderPickerPath, setFolderPickerPath]     = useState('');
  const [folderPickerParent, setFolderPickerParent] = useState<string | null>(null);
  const [folderPickerDirs, setFolderPickerDirs]     = useState<string[]>([]);
  const [folderPickerLoading, setFolderPickerLoading] = useState(false);
  const [folderPickerError, setFolderPickerError]   = useState('');
  const folderPickerFloorRef = useRef<string | null>(null); // picker won't go above this dir
  const screenInterval = useRef<ReturnType<typeof setInterval> | null>(null);
  const messagesScrollRef = useRef<ScrollView>(null);
  const isLoadingMessagesRef = useRef(false);
  const hangWatcherRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastScreenRef = useRef('');
  const lastScreenChangeRef = useRef(Date.now());
  const hungTerminalRef = useRef('');
  const askStartedRef = useRef(false); // true only once /ask actually fires — STT wait shouldn't count as "hung"
  const [sessionHung, setSessionHung] = useState(false);

  // ── Configurable settings ─────────────────────────────────────────────────
  const [serverUrl, setServerUrl]         = useState('');
  const [serverApiKey, setServerApiKey]   = useState('');
  const [servers, setServers]             = useState<ServerProfile[]>([]);
  const [currentServerId, setCurrentServerId] = useState('');
  const [serversOpen, setServersOpen]     = useState(false);
  const [serverDropdownOpen, setServerDropdownOpen] = useState(false);
  const [serverFormOpen, setServerFormOpen] = useState(false);
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [serverFormName, setServerFormName]     = useState('');
  const [serverFormUrl, setServerFormUrl]       = useState('');
  const [serverFormApiKey, setServerFormApiKey] = useState('');
  const [serverFormDir, setServerFormDir]       = useState('');
  const [groqApiKey, setGroqApiKey]       = useState('');
  const [projectsDir, setProjectsDir]     = useState('');
  const [settingsReady, setSettingsReady] = useState(false);
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  const [serverOnline, setServerOnline]   = useState<boolean | null>(null);
  const [serverVersionMismatch, setServerVersionMismatch] = useState(false);
  const healthFailCount = useRef(0);
  const [weeklyUsagePct, setWeeklyUsagePct] = useState<number | null>(null);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => {
      setKeyboardVisible(true);
      keyboardVisibleRef.current = true;
      const shellName = openShellSessionsRef.current[currentPageIndexRef.current - 1];
      if (shellName && shellAutoScroll.current[shellName] !== false) setTimeout(() => shellTerminalRefs.current[shellName]?.scrollToEnd({ animated: true }), 300);
      if (!shellName && terminalOpen) setTimeout(() => { terminalAtBottom.current = true; terminalScrollRef.current?.scrollToEnd({ animated: true }); }, 300);
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      setKeyboardVisible(false);
      keyboardVisibleRef.current = false;
    });
    return () => { show.remove(); hide.remove(); };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Weekly usage %: the server itself only refreshes this once an hour, so
  // there's no point asking more often than that from here.
  useEffect(() => {
    if (!settingsReady || !serverUrl || !serverApiKey) return;
    async function fetchUsage() {
      try {
        const r = await fetch(`${serverUrl}/usage`, { headers: apiHeaders() });
        if (!r.ok) return;
        const data = await r.json();
        if (typeof data.weekly_pct === 'number') setWeeklyUsagePct(data.weekly_pct);
      } catch {}
    }
    fetchUsage();
    const timer = setInterval(fetchUsage, 15 * 60 * 1000);
    return () => clearInterval(timer);
  }, [settingsReady, serverUrl, serverApiKey]);

  useEffect(() => {
    if (lockTimeout === 0 || pinMode !== 'unlocked') return;
    const interval = setInterval(() => {
      // Actively busy (recording a long voice message, waiting on a reply,
      // or playing one back) counts as activity even with no touch — a long
      // dictation or a long wait shouldn't get cut off by the PIN lock.
      // Passive wake-word listening doesn't count: the phone can sit
      // unattended in that state for a long time, so the lock still applies.
      if (status === 'recording' || status === 'processing' || status === 'speaking') {
        lastActivityRef.current = Date.now();
        return;
      }
      if (Date.now() - lastActivityRef.current > lockTimeout * 60 * 1000) {
        Keyboard.dismiss();
        encryptionKeyRef.current = null;
        setPinMode('enter');
      }
    }, 30_000);
    return () => clearInterval(interval);
  }, [lockTimeout, pinMode, status]);

  function resetActivity() { lastActivityRef.current = Date.now(); }

  useEffect(() => {
    if (status !== 'processing' || terminalOpen || !currentSession || !serverUrl || !serverApiKey) {
      if (hangWatcherRef.current) { clearInterval(hangWatcherRef.current); hangWatcherRef.current = null; }
      setSessionHung(false);
      return;
    }
    lastScreenRef.current = '';
    lastScreenChangeRef.current = Date.now();
    askStartedRef.current = false;
    // suspect positions: Map<charIndex, Set<charsSeenThere>>
    const suspectPositions = new Map<number, Set<string>>();
    let active = true;
    let initialLogged = false;
    hangWatcherRef.current = setInterval(async () => {
      try {
        const r = await fetch(`${serverUrl}/screen?session=${encodeURIComponent(currentSession)}&api_key=${encodeURIComponent(serverApiKey)}`);
        const data = await r.json();
        if (!active) return;
        const screen = (data.screen ?? '').trimEnd().replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
        const prev = lastScreenRef.current;
        lastScreenRef.current = screen;

        if (!prev) return; // first snapshot, nothing to compare
        if (!askStartedRef.current) return; // still waiting on STT — not a terminal hang yet

        // Find differing lines (for logging when hung)
        const currLines = screen.split('\n');
        const prevLines = prev.split('\n');

        // Find differing positions (for hang detection logic)
        const maxLen = Math.max(screen.length, prev.length);
        const diffs: number[] = [];
        for (let i = 0; i < maxLen; i++) {
          if ((screen[i] ?? '') !== (prev[i] ?? '')) diffs.push(i);
        }

        const sinceChange = Date.now() - lastScreenChangeRef.current;

        function logHung() {
          const now = new Date();
          const ts = `${now.getHours().toString().padStart(2,'0')}:${now.getMinutes().toString().padStart(2,'0')}:${now.getSeconds().toString().padStart(2,'0')}`;
          if (!initialLogged) {
            initialLogged = true;
            console.log(`${ts} [initial]`);
            currLines.forEach((line: string, i: number) => console.log(`[${i+1}] ${line}`));
          } else {
            const maxLines = Math.max(currLines.length, prevLines.length);
            let hasChanges = false;
            for (let i = 0; i < maxLines; i++) {
              if ((currLines[i] ?? '') !== (prevLines[i] ?? '')) {
                if (!hasChanges) { console.log(ts); hasChanges = true; }
                console.log(`[${i+1}] prev: ${prevLines[i] ?? ''}`);
                console.log(`[${i+1}] curr: ${currLines[i] ?? ''}`);
              }
            }
            if (!hasChanges) console.log(`${ts} no diff`);
          }
        }

        if (diffs.length === 0) {
          // No change at all
          if (sinceChange > hangTimeout * 1000) { hungTerminalRef.current = screen; setSessionHung(true); logHung(); }
        } else if (diffs.length > 5) {
          // Many chars changed — real progress
          suspectPositions.clear();
          lastScreenChangeRef.current = Date.now();
          setSessionHung(false);
        } else {
          // Small change — check if it's just cycling symbols
          let realChange = false;
          for (const pos of diffs) {
            const ch = screen[pos] ?? '';
            if (!suspectPositions.has(pos)) {
              // First time seeing this position change
              suspectPositions.set(pos, new Set([prev[pos] ?? '', ch]));
            } else {
              const seen = suspectPositions.get(pos)!;
              if (!seen.has(ch)) {
                // New symbol at this position → real progress
                seen.add(ch);
                realChange = true;
              }
            }
          }
          if (realChange) {
            suspectPositions.clear();
            lastScreenChangeRef.current = Date.now();
            setSessionHung(false);
          } else if (sinceChange > hangTimeout * 1000) {
            hungTerminalRef.current = screen; setSessionHung(true);
          }
        }
      } catch {}
    }, 5000);
    return () => { active = false; if (hangWatcherRef.current) { clearInterval(hangWatcherRef.current); hangWatcherRef.current = null; } };
  }, [status, terminalOpen, currentSession, serverUrl, serverApiKey]);

  useEffect(() => {
    if (sessionHung && hapticOnHang !== 'none') {
      const style = hapticOnHang === 'light'  ? Haptics.ImpactFeedbackStyle.Light
                  : hapticOnHang === 'medium' ? Haptics.ImpactFeedbackStyle.Medium
                  :                             Haptics.ImpactFeedbackStyle.Heavy;
      Haptics.impactAsync(style);
    }
    if (!sessionHung) { watchdogCalledRef.current = false; return; }
    if (!watchdogEnabled || watchdogCalledRef.current) return;
    watchdogCalledRef.current = true;
    const recentMessages = messages.slice(-4).map(m => ({ role: m.role === 'claude' ? 'assistant' : 'user', text: m.text }));
    fetch(`${serverUrl}/watchdog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': serverApiKey },
      body: JSON.stringify({ session: currentSession, messages: recentMessages }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.resolved) { setSessionHung(false); return; }
        fetch(`${serverUrl}/screen?session=${encodeURIComponent(currentSession)}&api_key=${encodeURIComponent(serverApiKey)}`)
          .then(r => r.json())
          .then(d => {
            const screen = (d.screen ?? '').trimEnd().replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
            if (screen !== hungTerminalRef.current) setSessionHung(false);
          })
          .catch(() => {});
      })
      .catch(() => {});
  }, [sessionHung]);

  useEffect(() => {
    setTimeout(() => messagesScrollRef.current?.scrollToEnd({ animated: true }), 100);
  }, [messages]);

  useEffect(() => {
    if (!currentSession) return;
    isLoadingMessagesRef.current = true;
    AsyncStorage.getItem(`messages_${currentServerId}_${currentSession}`)
      .then(saved => {
        if (saved) {
          const json = decrypt(saved);
          setMessages(json ? JSON.parse(json) : []);
        } else {
          setMessages([]);
        }
      })
      .catch(() => {})
      .finally(() => { isLoadingMessagesRef.current = false; });
  }, [currentServerId, currentSession]);

  useEffect(() => {
    if (!currentSession || isLoadingMessagesRef.current) return;
    AsyncStorage.setItem(`messages_${currentServerId}_${currentSession}`, encrypt(JSON.stringify(messages))).catch(() => {});
  }, [messages]);

  function appendMessage(msg: Message) {
    lastActivityRef.current = Date.now();
    setMessages(prev => {
      const next = [...prev, msg];
      return next.length > MAX_MESSAGES ? next.slice(next.length - MAX_MESSAGES) : next;
    });
  }

  // Load settings after PIN unlock (so encrypted fields can be decrypted)
  useEffect(() => {
    if (pinMode !== 'unlocked') return;
    async function loadSettings() {
      const [serversRaw, currentServerIdVal, url, apiKey, groq, projDir, lang, tts, haptic, gender, lockTimeoutVal, savedSession, sessionLockingVal, hapticOnHangVal, hangTimeoutVal, fontSizeVal, terminalLinesVal, anchorVad, savedWwThreshold, savedWwTriggerWord] = await Promise.all([
        AsyncStorage.getItem(STORAGE_KEYS.servers),
        AsyncStorage.getItem(STORAGE_KEYS.currentServerId),
        AsyncStorage.getItem(STORAGE_KEYS.serverUrl),
        AsyncStorage.getItem(STORAGE_KEYS.serverApiKey),
        AsyncStorage.getItem(STORAGE_KEYS.groqApiKey),
        AsyncStorage.getItem(STORAGE_KEYS.projectsDir),
        AsyncStorage.getItem(STORAGE_KEYS.language),
        AsyncStorage.getItem(STORAGE_KEYS.ttsEnabled),
        AsyncStorage.getItem(STORAGE_KEYS.hapticStyle),
        AsyncStorage.getItem(STORAGE_KEYS.voiceGender),
        AsyncStorage.getItem(STORAGE_KEYS.lockTimeout),
        AsyncStorage.getItem(STORAGE_KEYS.currentSession),
        AsyncStorage.getItem(STORAGE_KEYS.sessionLocking),
        AsyncStorage.getItem(STORAGE_KEYS.hapticOnHang),
        AsyncStorage.getItem(STORAGE_KEYS.hangTimeout),
        AsyncStorage.getItem(STORAGE_KEYS.fontSize),
        AsyncStorage.getItem(STORAGE_KEYS.terminalLines),
        AsyncStorage.getItem(STORAGE_KEYS.anchorVadMode),
        AsyncStorage.getItem(STORAGE_KEYS.wwThreshold),
        AsyncStorage.getItem(STORAGE_KEYS.wwTriggerWord),
      ]);
      let serverList: ServerProfile[] = [];
      try { serverList = serversRaw ? JSON.parse(decrypt(serversRaw)) : []; } catch { serverList = []; }

      let activeId = currentServerIdVal ?? '';
      if (serverList.length === 0 && url) {
        // migrate legacy single-server config into the new servers list
        const migrated: ServerProfile = {
          id: 'default',
          name: 'Default',
          url: decrypt(url),
          apiKey: apiKey ? decrypt(apiKey) : '',
          projectsDir: projDir ? projDir.trim() : '',
        };
        serverList = [migrated];
        activeId = migrated.id;
        AsyncStorage.setItem(STORAGE_KEYS.servers, encrypt(JSON.stringify(serverList))).catch(() => {});
        AsyncStorage.setItem(STORAGE_KEYS.currentServerId, activeId).catch(() => {});
      }
      setServers(serverList);
      const activeServer = serverList.find(s => s.id === activeId) ?? serverList[0];
      if (activeServer) {
        setCurrentServerId(activeServer.id);
        setServerUrl(activeServer.url);
        setServerApiKey(activeServer.apiKey);
        setProjectsDir(activeServer.projectsDir);
      }

      if (groq)    setGroqApiKey(decrypt(groq));
      if (lang)    setLanguage(lang);
      if (tts !== null) setTtsEnabled(tts === 'true');
      if (haptic)           setHapticStyle(haptic);
      if (gender)           setVoiceGender(gender as 'female' | 'male');
      if (lockTimeoutVal !== null) setLockTimeout(parseInt(lockTimeoutVal) || 0);
      if (savedSession)           setCurrentSession(decrypt(savedSession));
      if (sessionLockingVal !== null) setSessionLocking(sessionLockingVal !== 'false');
      if (hapticOnHangVal)          setHapticOnHang(hapticOnHangVal);
      if (hangTimeoutVal !== null)  setHangTimeout(parseInt(hangTimeoutVal) || 20);
      if (fontSizeVal !== null)     { const v = parseInt(fontSizeVal) || 15; setFontSize(v); setFontSizeText(String(v)); }
      if (terminalLinesVal !== null) { const v = parseInt(terminalLinesVal) || 10; setTerminalLines(v); setTerminalLinesText(String(v)); }
      if (anchorVad === 'true') toggleAnchorVad(true);
      if (savedWwThreshold) { const v = parseFloat(savedWwThreshold); setWwThreshold(v); wwThresholdRef.current = v; }
      if (savedWwTriggerWord) { setWwTriggerWord(savedWwTriggerWord); wwTriggerWordRef.current = savedWwTriggerWord; }

      const watchdog = await AsyncStorage.getItem(STORAGE_KEYS.watchdogEnabled);
      if (watchdog !== null) setWatchdogEnabled(watchdog === 'true');

      // Restore open shell sessions, verify they still exist
      const savedShell = await AsyncStorage.getItem(STORAGE_KEYS.openShellSessions);
      if (savedShell && activeServer) {
        try {
          const saved: string[] = JSON.parse(decrypt(savedShell));
          const r = await fetch(`${activeServer.url}/shell-sessions`, {
            headers: { 'x-api-key': activeServer.apiKey },
          });
          const data = await r.json();
          const existing: string[] = data.sessions ?? [];
          const valid = saved.filter(n => existing.includes(n));
          if (valid.length > 0) setOpenShellSessions(valid);
        } catch {}
      }

      setSettingsReady(true);
    }
    loadSettings();
  }, [pinMode]);

  useEffect(() => {
    if (!settingsReady) return;
    fetch('https://api.github.com/repos/dim4ai/claude-wheel/releases/latest')
      .then(r => r.json())
      .then(data => {
        const latest = (data.tag_name ?? '').replace(/^v/, '');
        if (latest && latest !== APP_VERSION) {
          setUpdateVersion(latest);
        }
      })
      .catch(() => {});
  }, [settingsReady]);

  useEffect(() => {
    openShellSessionsRef.current = openShellSessions;
    if (settingsReady && openShellSessions.length >= 0) {
      AsyncStorage.setItem(STORAGE_KEYS.openShellSessions, encrypt(JSON.stringify(openShellSessions))).catch(() => {});
    }
  }, [openShellSessions, settingsReady]);

  useEffect(() => {
    if (settingsReady && pinMode === 'unlocked' && !sessionLocking) {
      Alert.alert(
        'No request locking',
        'Request locking is disabled. Simultaneous requests from multiple users may conflict.',
        [{ text: 'OK' }]
      );
    }
  }, [settingsReady]);

  async function saveSettings(updates: Partial<{
    serverUrl: string; serverApiKey: string; groqApiKey: string;
    projectsDir: string; language: string; ttsEnabled: boolean;
    hapticStyle: string; voiceGender: string; lockTimeout: number;
  }>) {
    const pairs: [string, string][] = [];
    if (updates.serverUrl    !== undefined) pairs.push([STORAGE_KEYS.serverUrl,    encrypt(updates.serverUrl)]);
    if (updates.serverApiKey !== undefined) pairs.push([STORAGE_KEYS.serverApiKey, encrypt(updates.serverApiKey)]);
    if (updates.groqApiKey   !== undefined) pairs.push([STORAGE_KEYS.groqApiKey,   encrypt(updates.groqApiKey)]);
    if (updates.projectsDir  !== undefined) pairs.push([STORAGE_KEYS.projectsDir,  updates.projectsDir]);
    if (updates.language     !== undefined) pairs.push([STORAGE_KEYS.language,     updates.language]);
    if (updates.ttsEnabled   !== undefined) pairs.push([STORAGE_KEYS.ttsEnabled,   String(updates.ttsEnabled)]);
    if (updates.hapticStyle  !== undefined) pairs.push([STORAGE_KEYS.hapticStyle,  updates.hapticStyle]);
    if (updates.voiceGender  !== undefined) pairs.push([STORAGE_KEYS.voiceGender,  updates.voiceGender]);
    if (updates.lockTimeout  !== undefined) pairs.push([STORAGE_KEYS.lockTimeout,  String(updates.lockTimeout)]);
    await AsyncStorage.multiSet(pairs);
  }

  // ── Server profiles (multi-server support) ─────────────────────────────────

  async function persistServers(list: ServerProfile[]) {
    setServers(list);
    await AsyncStorage.setItem(STORAGE_KEYS.servers, encrypt(JSON.stringify(list))).catch(() => {});
  }

  function applyServer(s: ServerProfile) {
    setCurrentServerId(s.id);
    setServerUrl(s.url);
    setServerApiKey(s.apiKey);
    setProjectsDir(s.projectsDir);
    setCurrentSession('');
    setMessages([]);
    setSessionsList([]);
    setOpenShellSessions([]);
    AsyncStorage.setItem(STORAGE_KEYS.currentServerId, s.id).catch(() => {});
  }

  function openAddServerForm() {
    setEditingServerId(null);
    setServerFormName(''); setServerFormUrl(''); setServerFormApiKey(''); setServerFormDir('');
    setServerFormOpen(true);
  }

  function openEditServerForm(s: ServerProfile) {
    setEditingServerId(s.id);
    setServerFormName(s.name); setServerFormUrl(s.url); setServerFormApiKey(s.apiKey); setServerFormDir(s.projectsDir);
    setServerFormOpen(true);
  }

  async function saveServerForm() {
    const url = serverFormUrl.trim().replace(/\/+$/, '');
    if (!url) return;
    const entry: ServerProfile = {
      id: editingServerId ?? Date.now().toString(),
      name: serverFormName.trim() || url,
      url,
      apiKey: serverFormApiKey.trim(),
      projectsDir: serverFormDir.trim(),
    };
    const wasEmpty = servers.length === 0;
    const next = editingServerId
      ? servers.map(s => s.id === editingServerId ? entry : s)
      : [...servers, entry];
    await persistServers(next);
    setServerFormOpen(false);
    if (entry.id === currentServerId || wasEmpty) applyServer(entry);
  }

  async function deleteServerEntry(id: string) {
    const next = servers.filter(s => s.id !== id);
    await persistServers(next);
    if (id === currentServerId) {
      if (next.length) {
        applyServer(next[0]);
      } else {
        setCurrentServerId('');
        setServerUrl('');
        setServerApiKey('');
        setProjectsDir('');
        AsyncStorage.setItem(STORAGE_KEYS.currentServerId, '').catch(() => {});
      }
    }
  }

  // Health check
  async function checkHealth(url: string) {
    if (!url) { setServerOnline(null); return; }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 10000);
    try {
      const r = await fetch(`${url}/health`, { signal: abort.signal });
      if (r.ok) {
        healthFailCount.current = 0;
        setServerOnline(true);
        const data = await r.json().catch(() => ({}));
        setServerVersionMismatch(!!data.version && semverLt(data.version, MIN_SERVER_VERSION));
      } else {
        healthFailCount.current += 1;
        if (healthFailCount.current >= 2) setServerOnline(false);
      }
    } catch {
      healthFailCount.current += 1;
      if (healthFailCount.current >= 2) setServerOnline(false);
    } finally {
      clearTimeout(timer);
    }
  }

  const healthIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  function scheduleHealth(url: string, online: boolean | null) {
    if (healthIntervalRef.current) clearInterval(healthIntervalRef.current);
    const delay = online ? 30000 : 15000;
    healthIntervalRef.current = setInterval(() => checkHealth(url), delay);
  }

  useEffect(() => {
    if (!settingsReady) return;
    checkHealth(serverUrl);
    scheduleHealth(serverUrl, serverOnline);
    return () => { if (healthIntervalRef.current) clearInterval(healthIntervalRef.current); };
  }, [settingsReady, serverUrl, serverOnline]);

  // Refresh session after settings are ready
  useEffect(() => { if (settingsReady && serverUrl && serverApiKey) refreshSession(); }, [settingsReady, serverUrl, serverApiKey]);

  // ── Helpers ───────────────────────────────────────────────────────────────
  function apiHeaders(extra?: Record<string, string>) {
    const headers: Record<string, string> = { 'x-api-key': serverApiKey };
    if (groqApiKey) headers['x-groq-api-key'] = groqApiKey;
    return { ...headers, ...extra };
  }

  async function refreshSession() {
    try {
      const r = await fetch(`${serverUrl}/dispatch?action=list`, {
        method: 'POST',
        headers: apiHeaders(),
      });
      const data = await r.json();
      if (data.sessions) setSessionsList([...data.sessions].sort((a: any, b: any) => a.name.localeCompare(b.name)));
    } catch {}
  }

  async function loadSessions(override?: { url: string; apiKey: string }) {
    // Accepts an explicit server to load from so callers that just switched
    // servers (applyServer only schedules a state update, it doesn't apply
    // synchronously) don't fetch against the stale serverUrl/serverApiKey
    // still closed over from this render - that produced a list that looked
    // like it "didn't refresh" until the menu was closed and reopened,
    // forcing a fresh render with the now-updated values.
    const url = override?.url ?? serverUrl;
    const headers = apiHeaders(override ? { 'x-api-key': override.apiKey } : undefined);
    try {
      const r = await fetch(`${url}/dispatch?action=list`, {
        method: 'POST', headers,
      });
      const data = await r.json();
      if (data.sessions) setSessionsList([...data.sessions].sort((a: any, b: any) => a.name.localeCompare(b.name)));
    } catch {}
    try {
      const r = await fetch(`${url}/shell-sessions`, { headers });
      const data = await r.json();
      if (data.sessions) setShellSessionsList(data.sessions.map((name: string) => ({ name, running: true })));
    } catch {}
    try {
      const r = await fetch(`${url}/ssh-connections`, { headers });
      const data = await r.json();
      if (data.connections) setSshConnections(data.connections);
    } catch {}
  }

  function openShellLikeSession(name: string) {
    setOpenShellSessions(prev => (prev.includes(name) ? prev : [...prev, name]));
    setSessionsOpen(false);
    setTimeout(() => {
      const idx = openShellSessions.includes(name)
        ? openShellSessions.indexOf(name) + 1
        : openShellSessions.length + 1;
      pagerRef.current?.scrollTo({ x: screenWidth * idx, animated: true });
      setCurrentPageIndex(idx);
    }, 100);
  }

  async function connectSsh(conn: {id: string; name: string}) {
    setConnectingSshId(conn.id);
    try {
      const r = await fetch(`${serverUrl}/ssh-connect?id=${encodeURIComponent(conn.id)}`, {
        method: 'POST', headers: apiHeaders(),
      });
      if (!r.ok) throw new Error(`Server error: ${r.status}`);
      const data = await r.json();
      openShellLikeSession(data.session);
      await loadSessions();
    } catch (e: any) {
      Alert.alert('Connection error', String(e?.message ?? e));
    } finally {
      setConnectingSshId(null);
    }
  }

  function disconnectSsh(conn: {id: string; name: string}) {
    Alert.alert(
      'Disconnect',
      `Close the SSH connection to "${conn.name}"?`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Disconnect', style: 'destructive', onPress: async () => {
          try {
            await fetch(`${serverUrl}/ssh-disconnect?id=${encodeURIComponent(conn.id)}`, {
              method: 'POST', headers: apiHeaders(),
            });
          } catch {}
          await loadSessions();
        }},
      ]
    );
  }

  function startEditSsh(conn: {id: string; name: string; host: string; port: number; user: string}) {
    setSshEditId(conn.id);
    setSshFormName(conn.name);
    setSshFormHost(conn.host);
    setSshFormPort(String(conn.port || 22));
    setSshFormUser(conn.user);
    setSshFormPassword('');
    setSshTestResult(null);
    setNewSshExpanded(true);
  }

  function resetSshForm() {
    setSshEditId(null);
    setSshFormName('');
    setSshFormHost('');
    setSshFormPort('');
    setSshFormUser('');
    setSshFormPassword('');
    setSshTestResult(null);
    setNewSshExpanded(false);
  }

  async function saveSshConnection() {
    const name = sshFormName.trim();
    const host = sshFormHost.trim();
    const port = parseInt(sshFormPort.trim(), 10) || 22;
    const user = sshFormUser.trim();
    if (!name || !host || !user) return;
    if (!sshEditId && !sshFormPassword) return;
    setSavingSsh(true);
    try {
      if (sshEditId) {
        await fetch(`${serverUrl}/ssh-connections?id=${encodeURIComponent(sshEditId)}`, {
          method: 'PUT',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name, host, port, user, password: sshFormPassword }),
        });
      } else {
        await fetch(`${serverUrl}/ssh-connections`, {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name, host, port, user, password: sshFormPassword }),
        });
      }
      resetSshForm();
      await loadSessions();
    } catch (e: any) {
      Alert.alert('Error', String(e?.message ?? e));
    } finally {
      setSavingSsh(false);
    }
  }

  async function testSshConnection() {
    setTestingSsh(true);
    setSshTestResult(null);
    try {
      const body: any = (sshEditId && !sshFormPassword)
        ? { id: sshEditId }
        : {
            host: sshFormHost.trim(),
            port: parseInt(sshFormPort.trim(), 10) || 22,
            user: sshFormUser.trim(),
            password: sshFormPassword,
          };
      const r = await fetch(`${serverUrl}/ssh-test`, {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      });
      const data = await r.json();
      setSshTestResult(data.ok ? 'Подключение успешно ✅' : `Ошибка: ${data.error || 'не удалось подключиться'}`);
    } catch (e: any) {
      setSshTestResult('Ошибка: ' + String(e?.message ?? e));
    } finally {
      setTestingSsh(false);
    }
  }

  function deleteSshConnection(conn: {id: string; name: string}) {
    Alert.alert(
      'Delete SSH connection',
      `Delete "${conn.name}"? The saved password will be removed from the server.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: async () => {
          try {
            await fetch(`${serverUrl}/ssh-connections?id=${encodeURIComponent(conn.id)}`, {
              method: 'DELETE', headers: apiHeaders(),
            });
          } catch {}
          setSshConnections(prev => prev.filter(c => c.id !== conn.id));
          if (sshEditId === conn.id) resetSshForm();
        }},
      ]
    );
  }

  async function switchSession(name: string) {
    const doSwitch = async () => {
      cancelProcessing();
      try {
        await fetch(`${serverUrl}/dispatch?action=switch&session=${encodeURIComponent(name)}`, {
          method: 'POST', headers: apiHeaders(),
        });
        setCurrentSession(name);
        AsyncStorage.setItem(STORAGE_KEYS.currentSession, encrypt(name)).catch(() => {});
        setSessionsOpen(false);
        if (anchorVadActiveRef.current) setStatus('listening');
      } catch {}
    };
    if (!sessionLocking) {
      Alert.alert(
        'No request locking',
        'Request locking is disabled. Make sure no one else is working in this session.',
        [{ text: 'Cancel', style: 'cancel' }, { text: 'Switch', onPress: doSwitch }]
      );
    } else {
      doSwitch();
    }
  }

  async function doRenameSession(oldName: string, newName: string) {
    try {
      await fetch(`${serverUrl}/dispatch?action=rename&session=${encodeURIComponent(oldName)}&new_name=${encodeURIComponent(newName)}`, {
        method: 'POST', headers: apiHeaders(),
      });
      if (oldName === currentSession) {
        setCurrentSession(newName);
        AsyncStorage.setItem(STORAGE_KEYS.currentSession, encrypt(newName)).catch(() => {});
      }
      await loadSessions();
    } catch {}
    setRenameSession(null);
    setRenameInput('');
  }

  async function stopSession(name: string) {
    try {
      await fetch(`${serverUrl}/dispatch?action=stop&session=${encodeURIComponent(name)}`, {
        method: 'POST', headers: apiHeaders(),
      });
      await loadSessions();
      if (name === currentSession) {
        Keyboard.dismiss();
        encryptionKeyRef.current = null;
        setPinMode('enter');
      }
    } catch {}
  }

  function closeSession(name: string) {
    Alert.alert(
      'Delete session',
      `Remove "${name}" from the list? The directory will not be deleted.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: async () => {
          try {
            await fetch(`${serverUrl}/dispatch?action=close&session=${encodeURIComponent(name)}`, {
              method: 'POST', headers: apiHeaders(),
            });
            await loadSessions();
          } catch {}
        }},
      ]
    );
  }

  function killShellSession(name: string) {
    Alert.alert(
      'Kill shell session',
      `Kill "${name}"? The tmux session will be terminated.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Kill', style: 'destructive', onPress: async () => {
          try {
            await fetch(`${serverUrl}/shell-session?session=${encodeURIComponent(name)}`, {
              method: 'DELETE', headers: apiHeaders(),
            });
          } catch {}
          setOpenShellSessions(prev => prev.filter(n => n !== name));
          setShellSessionsList(prev => prev.filter(s => s.name !== name));
          pagerRef.current?.scrollTo({ x: 0, animated: true });
          setCurrentPageIndex(0);
        }},
      ]
    );
  }

  function recreateSession(name: string) {
    Alert.alert(
      'Clear context?',
      `Session "${name}" will be restarted with a fresh context. Conversation history will be lost.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Clear', style: 'destructive', onPress: async () => {
          try {
            await fetch(`${serverUrl}/dispatch?action=recreate&session=${encodeURIComponent(name)}`, {
              method: 'POST', headers: apiHeaders(),
            });
            await AsyncStorage.removeItem(`messages_${currentServerId}_${name}`);
            setMessages([]);
          } catch {}
        }},
      ]
    );
  }

  async function createSession() {
    if (!newSessionName.trim()) return;
    setSessionError('');
    const baseDir = projectsDir.trim();
    if (!baseDir) {
      setSessionError('Set the projects directory for this server (Connection → Manage servers)');
      setTimeout(() => setSessionError(''), 5000);
      return;
    }
    const dir = newSessionDir.trim();
    if (dir && !dir.startsWith(baseDir)) {
      setSessionError(`Directory must be inside ${baseDir}`);
      setTimeout(() => setSessionError(''), 5000);
      return;
    }
    setCreatingSession(true);
    try {
      const params = new URLSearchParams({ action: 'create', session: newSessionName.trim() });
      if (dir) params.set('dir', dir);
      if (projectMode) params.set('project_mode', '1');
      if (logConversation) params.set('log_conversation', '1');
      const res = await fetch(`${serverUrl}/dispatch?${params}`, { method: 'POST', headers: apiHeaders() });
      if (!res.ok) throw new Error(`Server error: ${res.status}`);
      setNewSessionName('');
      setNewSessionDir('');
      setDirEdited(false);
      setLogConversation(false);
      setSessionError('');
      await loadSessions();
    } catch (e) { setSessionError('Error creating session: ' + e); setTimeout(() => setSessionError(''), 5000); }
    finally { setCreatingSession(false); }
  }

  // ── Folder picker (connect to an existing project directory) ──────────────

  async function loadFolderPicker(path?: string) {
    setFolderPickerLoading(true);
    setFolderPickerError('');
    try {
      const params = path ? `&path=${encodeURIComponent(path)}` : '';
      const r = await fetch(`${serverUrl}/list-dirs?api_key=${encodeURIComponent(serverApiKey)}${params}`);
      const data = await r.json();
      if (!r.ok) throw new Error(data.detail || `Server error: ${r.status}`);
      setFolderPickerPath(data.path);
      setFolderPickerParent(data.parent);
      setFolderPickerDirs(data.dirs ?? []);
    } catch (e: any) {
      setFolderPickerError('Error: ' + (e?.message ?? e));
    } finally {
      setFolderPickerLoading(false);
    }
  }

  function openFolderPicker() {
    folderPickerFloorRef.current = projectsDir.trim() || null;
    setFolderPickerOpen(true);
    loadFolderPicker(folderPickerFloorRef.current ?? undefined);
  }

  function chooseFolderPickerResult() {
    setNewSessionDir(folderPickerPath);
    setDirEdited(true);
    if (!newSessionName.trim()) {
      setNewSessionName(folderPickerPath.split('/').filter(Boolean).pop() ?? '');
    }
    setFolderPickerOpen(false);
  }

  async function fetchScreen() {
    try {
      const r = await fetch(`${serverUrl}/screen?session=${encodeURIComponent(currentSession)}&api_key=${encodeURIComponent(serverApiKey)}&start=0&count=2000`);
      const data = await r.json();
      setScreenLines((data.screen ?? '').trimEnd().split('\n'));
      if (terminalAtBottom.current) {
        setTimeout(() => terminalScrollRef.current?.scrollToEnd({ animated: false }), 50);
      }
    } catch {}
  }

  async function sendShellInput(name: string, text: string, key?: string, raw?: boolean) {
    await fetch(`${serverUrl}/shell-input?session=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(key ? { key } : raw ? { text, raw: true } : { text }),
    });
  }

  async function onShellInputChange(name: string, newText: string) {
    // If modifier key consumed this keystroke via onKeyPress, skip.
    if (shellModConsumedRef.current[name]) {
      shellModConsumedRef.current[name] = false;
      shellPrevInputRef.current[name] = '';
      setShellInputs(p => ({ ...p, [name]: '' }));
      return;
    }
    if (newText.length > 0) {
      await sendShellInput(name, newText, undefined, true);
    }
    shellPrevInputRef.current[name] = '';
    setShellInputs(p => ({ ...p, [name]: '' }));
  }

  // Poll shell screen for the current shell page
  useEffect(() => {
    if (currentPageIndex === 0 || openShellSessions.length === 0) return;
    const shellName = openShellSessions[currentPageIndex - 1];
    if (!shellName || !serverUrl) return;
    async function pollShellScreen() {
      try {
        const count = shellLineCounts.current[shellName] ?? 80;
        const r = await fetch(`${serverUrl}/shell-screen?session=${encodeURIComponent(shellName)}&count=${count}`, {
          headers: apiHeaders(),
        });
        if (!r.ok) {
          // Session no longer exists — close it and return to Claude
          setOpenShellSessions(prev => prev.filter(n => n !== shellName));
          pagerRef.current?.scrollTo({ x: 0, animated: true });
          setCurrentPageIndex(0);
          return;
        }
        const data = await r.json();
        setShellScreens(prev => ({ ...prev, [shellName]: (data.screen ?? '').trimEnd() }));
        if (data.cursor_x != null && data.cursor_y != null && data.pane_height != null) {
          const totalLines = (data.screen ?? '').trimEnd().split('\n').length;
          setShellCursors(prev => ({ ...prev, [shellName]: { x: data.cursor_x, y: data.cursor_y, paneHeight: data.pane_height, totalLines } }));
        }
        if (keyboardVisibleRef.current && shellAutoScroll.current[shellName] !== false) {
          setTimeout(() => shellTerminalRefs.current[shellName]?.scrollToEnd({ animated: false }), 50);
        }
      } catch {}
    }
    let polling = false;
    async function safePoll() {
      if (polling) return;
      polling = true;
      await pollShellScreen();
      polling = false;
    }
    safePoll();
    const interval = setInterval(safePoll, 1000);
    return () => clearInterval(interval);
  }, [currentPageIndex, openShellSessions, serverUrl]);

  async function sendKey(key: string) {
    try {
      await fetch(`${serverUrl}/keypress?key=${key}&session=${encodeURIComponent(currentSession)}&api_key=${encodeURIComponent(serverApiKey)}`, {
        method: 'POST',
      });
      setTimeout(fetchScreen, 300);
    } catch {}
  }

  function toggleTerminal() {
    if (!terminalOpen) {
      fetchScreen();
      screenInterval.current = setInterval(fetchScreen, 2000);
    } else {
      if (screenInterval.current) { clearInterval(screenInterval.current); screenInterval.current = null; }
    }
    setTerminalOpen(v => !v);
    setTimeout(() => messagesScrollRef.current?.scrollToEnd({ animated: false }), 50);
  }

  const abortControllerRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  // Identifies one record→ask→speak (or type→ask→speak) turn. Each top-level
  // send*()/speakMessage() call grabs the next value and only writes status
  // in its `finally` if this is still the latest one — otherwise a turn that
  // got cancelled (its TTS fetch kept running in the background regardless)
  // would clobber the status/recording a later turn already set up.
  const turnGenRef = useRef(0);

  function cancelProcessing() {
    cancelledRef.current = true;
    // Bump the turn generation so a send*() call already past this point
    // (e.g. its TTS fetch is still in flight — fetchTtsBase64 doesn't share
    // abortControllerRef, so aborting that alone doesn't stop it) can tell,
    // once it eventually resolves, that it's no longer current and must not
    // overwrite status/recordingRef out from under whatever started since.
    turnGenRef.current++;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (soundRef.current) {
      soundRef.current.stopAsync().catch(() => {});
      soundRef.current.unloadAsync().catch(() => {});
      soundRef.current = null;
    }
    setStatus('idle');
    setError('');
  }

  const recordingRef = useRef<Audio.Recording | null>(null);
  const soundRef     = useRef<Audio.Sound | null>(null);

  // ── Anchor VAD refs ───────────────────────────────────────────────────────
  const anchorVadActiveRef    = useRef(false);     // true while VAD mode is on
  const anchorProcessingRef   = useRef(false);     // true while sendAnchorAudio is running
  const anchorSavedRingerRef  = useRef<number | null>(null); // ringer mode before VAD (null = wasn't changed)
  const anchorManualSendRef   = useRef(false);     // true while sendTextContent/sendRecording is running


  // ── Beep ───────────────────────────────────────────────────────────────────
  async function playBeep(type: 'start' | 'end' = 'start') {
    try {
      const boost = type === 'end' ? 0.3 : 0.2;
      const { volume: current } = await VolumeManager.getVolume();
      VolumeManager.setVolume(Math.min(1.0, current + boost), { type: 'music', showUI: false }).catch(() => {});
      const file = type === 'end' ? require('../../assets/beep_end.mp3') : require('../../assets/beep.mp3');
      const { sound } = await Audio.Sound.createAsync(file, { volume: 1.0 });
      await sound.playAsync();
      sound.setOnPlaybackStatusUpdate((s) => {
        if (s.isLoaded && s.didJustFinish) {
          VolumeManager.setVolume(current, { type: 'music', showUI: false }).catch(() => {});
          sound.unloadAsync();
        }
      });
    } catch (e) { showError('beep: ' + e); }
  }

  // ── TTS ────────────────────────────────────────────────────────────────────
  function splitIntoChunks(text: string, minLen = TTS_CHUNK_MIN_LEN, firstMinLen = TTS_CHUNK_FIRST_MIN_LEN): string[] {
    const parts = text.split(/(?<=[.!?])\s+(?=[А-ЯA-ZЁ])/);
    const chunks: string[] = [];
    let current = '';
    for (const part of parts) {
      const limit = chunks.length === 0 ? firstMinLen : minLen;
      if (!current) {
        current = part;
      } else if (current.length + 1 + part.length > limit) {
        chunks.push(current);
        current = part;
      } else {
        current += ' ' + part;
      }
    }
    if (current) chunks.push(current);
    return chunks;
  }

  async function playBase64Mp3(base64: string, index: number): Promise<void> {
    const localUri = FileSystem.cacheDirectory + `tts_chunk_${index}.mp3`;
    await FileSystem.writeAsStringAsync(localUri, base64, { encoding: FileSystem.EncodingType.Base64 });
    if (cancelledRef.current) return;
    const { sound } = await Audio.Sound.createAsync({ uri: localUri }, { shouldPlay: true });
    soundRef.current = sound;
    return new Promise((resolve) => {
      sound.setOnPlaybackStatusUpdate((s) => {
        if (cancelledRef.current) { resolve(); return; }
        if (s.isLoaded && s.didJustFinish) { sound.unloadAsync(); resolve(); }
      });
    });
  }

  const ttsGenRef = useRef(0);

  async function fetchTtsBase64(text: string): Promise<string> {
    const abort = new AbortController();
    // Server's own per-chunk timeout (proxy call) is 45s and always resolves
    // with 200 audio (real or a fallback "error" clip) instead of throwing —
    // so this just needs to outlast that, not race it.
    const timeout = setTimeout(() => abort.abort(), 55000);
    try {
      const resp = await fetch(`${serverUrl}/tts?api_key=${encodeURIComponent(serverApiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language, gender: voiceGender }),
        signal: abort.signal,
      });
      if (!resp.ok) throw new Error(`TTS error: ${resp.status}`);
      const blob = await resp.blob();
      return new Promise((res, rej) => {
        const reader = new FileReader();
        reader.onload = () => res((reader.result as string).split(',')[1]);
        reader.onerror = rej;
        reader.readAsDataURL(blob);
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  async function speak(text: string): Promise<void> {
    // A hung chunk request can resolve long after the user cancelled this
    // speak() call and started a new one (which resets cancelledRef) — the
    // generation check below catches that case, which a shared boolean can't.
    const myGen = ++ttsGenRef.current;
    const stale = () => cancelledRef.current || ttsGenRef.current !== myGen;
    try {
      const chunks = splitIntoChunks(text);
      if (chunks.length > 1) {
        // Only one chunk request in flight at a time (the server itself also
        // only processes one at a time, to ease load on the TTS proxy) — but
        // fetch chunk i+1 as soon as i starts playing, not after it finishes,
        // so there's no gap at the seam. Requests still land on the server
        // roughly one per chunk's playback duration apart, not all at once,
        // so no single one sits queued long enough to hit its own timeout.
        let pending = fetchTtsBase64(chunks[0]);
        for (let i = 0; i < chunks.length; i++) {
          if (stale()) return;
          const current = pending;
          if (i + 1 < chunks.length) {
            pending = fetchTtsBase64(chunks[i + 1]);
          }
          try {
            const base64 = await current;
            if (stale()) return;
            await playBase64Mp3(base64, i);
          } catch (e) {
            // A single chunk failing outright (network drop, abort, bad
            // status — the server itself already falls back to an "error"
            // clip for TTS-specific failures) shouldn't take the rest of the
            // response down with it. Skip it and keep going.
            if (stale()) return;
            console.warn('TTS chunk failed, skipping:', e);
          }
        }
      } else {
        const base64 = await fetchTtsBase64(text);
        if (stale()) return;
        await playBase64Mp3(base64, 0);
      }
    } catch (e) {
      showError('TTS error: ' + e);
    }
  }

  async function speakMessage(text: string) {
    if (status === 'processing' || status === 'speaking') return;
    cancelledRef.current = false;
    const myTurn = ++turnGenRef.current;
    setStatus('speaking');
    try {
      await speak(text);
    } finally {
      if (turnGenRef.current === myTurn) setStatus(anchorVadActiveRef.current ? 'listening' : 'idle');
    }
  }

  // ── Ask Claude: fire-and-poll ──────────────────────────────────────────────
  // A single request held open for the whole turn doesn't survive real mobile
  // networks — carrier NAT can silently drop a long, quiet connection without
  // telling either side, leaving this spinning forever even though the
  // session already finished. /ask just starts the turn and hands back an
  // id; poll /ask-status with it instead — short requests, so one dropped
  // poll just means the next one re-syncs rather than losing the result.
  function sleepOrAbort(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
      const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
      const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function askAndWait(text: string, source: 'voice' | undefined, signal: AbortSignal): Promise<{ text: string; speech_text?: string }> {
    const askRes = await fetch(`${serverUrl}/ask?session=${encodeURIComponent(currentSession)}&lock=${sessionLocking}`, {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(source ? { text, source } : { text }),
      signal,
    });
    if (!askRes.ok) {
      const err = await askRes.json().catch(() => ({}));
      throw new Error(err.detail || `Server error: ${askRes.status}`);
    }
    const { id } = await askRes.json();
    while (true) {
      await sleepOrAbort(2000, signal);
      let task: any;
      try {
        const statusRes = await fetch(`${serverUrl}/ask-status?id=${encodeURIComponent(id)}`, { headers: apiHeaders(), signal });
        if (!statusRes.ok) continue; // dropped/odd poll — task keeps running server-side, just retry
        task = await statusRes.json();
      } catch (e: any) {
        if (e?.name === 'AbortError') throw e;
        continue; // network hiccup on this one poll — try again
      }
      if (task.status === 'done') return { text: task.text ?? 'No response', speech_text: task.speech_text };
      if (task.status === 'error') throw new Error(task.detail || 'Ask failed');
      // still "running" — keep polling
    }
  }

  // ── Send recording to STT → Claude → TTS ──────────────────────────────────
  async function sendRecording() {
    if (!recordingRef.current) return;
    anchorManualSendRef.current = true;
    cancelledRef.current = false;
    const myTurn = ++turnGenRef.current;
    setStatus('processing');

    try {
      await recordingRef.current.stopAndUnloadAsync();
      const uri = recordingRef.current.getURI();
      recordingRef.current = null;
      if (!uri) return;

      const formData = new FormData();
      formData.append('audio', { uri, name: 'voice.m4a', type: 'audio/m4a' } as any);

      const abort = new AbortController();
      abortControllerRef.current = abort;

      const sttRes = await fetch(`${serverUrl}/stt?language=${language}`, {
        method: 'POST',
        headers: apiHeaders(),
        body: formData,
        signal: abort.signal,
      });
      const { text } = await sttRes.json();
      if (!text) return;

      appendMessage({ role: 'user', text });

      lastScreenChangeRef.current = Date.now();
      askStartedRef.current = true;
      const { text: claudeText, speech_text } = await askAndWait(text, 'voice', abort.signal);
      appendMessage({ role: 'claude', text: claudeText, speechText: speech_text });
      refreshSession();

      if (ttsEnabled) {
        setStatus('speaking');
        await speak(speech_text || claudeText);
      }

    } catch (e: any) {
      if (e?.name !== 'AbortError') showError('Error: ' + e);
    } finally {
      anchorManualSendRef.current = false;
      if (turnGenRef.current === myTurn) setStatus(anchorVadActiveRef.current ? 'listening' : 'idle');
    }
  }

  // ── Send typed text ───────────────────────────────────────────────────────
  async function sendTextContent(text: string) {
    if (!text || status === 'processing' || status === 'speaking') return;
    anchorManualSendRef.current = true;
    setMessages(prev => [...prev, { role: 'user', text }]);
    setStatus('processing');
    cancelledRef.current = false;
    const myTurn = ++turnGenRef.current;
    try {
      const abort = new AbortController();
      abortControllerRef.current = abort;
      lastScreenChangeRef.current = Date.now();
      askStartedRef.current = true;
      const { text: claudeText, speech_text } = await askAndWait(text, undefined, abort.signal);
      appendMessage({ role: 'claude', text: claudeText, speechText: speech_text });
      refreshSession();
      if (ttsEnabled) {
        setStatus('speaking');
        await speak(speech_text || claudeText);
      }
    } catch (e: any) {
      if (e?.name !== 'AbortError') showError('Error: ' + e);
    } finally {
      anchorManualSendRef.current = false;
      if (turnGenRef.current === myTurn) setStatus(anchorVadActiveRef.current ? 'listening' : 'idle');
    }
  }

  async function sendText() {
    const text = textInput.trim();
    if (!text) return;
    setTextInput('');
    await sendTextContent(text);
  }

  async function toggleAnchorVad(value: boolean) {
    setAnchorVadMode(value);
    AsyncStorage.setItem(STORAGE_KEYS.anchorVadMode, String(value)).catch(() => {});
    if (value) {
      const raw = await AsyncStorage.getItem(STORAGE_KEYS.wwReferences);
      const refs: number[][] = raw ? JSON.parse(raw) : [];
      if (refs.length === 0) {
        Alert.alert('Нет образцов', `Сначала запиши "${wwTriggerWordRef.current || 'привет'}" в настройках → "Слово активации".`);
        setAnchorVadMode(false);
        AsyncStorage.setItem(STORAGE_KEYS.anchorVadMode, 'false').catch(() => {});
        return;
      }
      anchorVadActiveRef.current = true;
      wwPhaseRef.current = 'waiting';
      wwCooldownUntilRef.current = 0;
      setStatus('listening');
      VolumeManager.getRingerMode().then((mode) => {
        if (mode !== RINGER_MODE.silent && mode !== RINGER_MODE.vibrate) {
          VolumeManager.getVolume().then(({ volume }) => {
            anchorSavedRingerRef.current = volume;
            VolumeManager.setVolume(0, { type: 'system', showUI: false }).catch(() => {});
          }).catch(() => {});
        } else {
          anchorSavedRingerRef.current = null; // already silent/vibrate, don't touch
        }
      }).catch(() => {});
      try { startBluetoothSco(); } catch (e) {}
      try {
        await WakeWordDetector.startListening(refs, 200);
      } catch (e: any) {
        showError('Wake-word: ' + String(e?.message ?? e));
        anchorVadActiveRef.current = false;
        setAnchorVadMode(false);
        return;
      }
    } else {
      anchorVadActiveRef.current = false;
      if (wwRecordingTimeoutRef.current) { clearTimeout(wwRecordingTimeoutRef.current); wwRecordingTimeoutRef.current = null; }
      try { await WakeWordDetector.stopListening(); } catch (e) {}
      if (wwPhaseRef.current === 'recording') {
        try { await WakeWordDetector.stopRecordingCommand(); } catch (e) {}
        wwPhaseRef.current = 'waiting';
      }
      if (anchorSavedRingerRef.current !== null) VolumeManager.setVolume(anchorSavedRingerRef.current, { type: 'system', showUI: false }).catch(() => {});
      try { stopBluetoothSco(); } catch (e) {}
      setStatus('idle');
    }
  }

  // ── Wake-word trigger (real flow: same word opens and closes) ──────────────
  async function wwOnTrigger() {
    if (wwPhaseRef.current === 'waiting') {
      wwPhaseRef.current = 'recording';
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      playBeep();
      setStatus('recording');
      try {
        await WakeWordDetector.startRecordingCommand();
      } catch (e: any) {
        showError('Wake-word rec: ' + String(e?.message ?? e));
        wwPhaseRef.current = 'waiting';
        return;
      }
      wwRecordingTimeoutRef.current = setTimeout(() => {
        if (wwPhaseRef.current === 'recording') wwOnTrigger();
      }, 5 * 60_000);
    } else {
      if (wwRecordingTimeoutRef.current) { clearTimeout(wwRecordingTimeoutRef.current); wwRecordingTimeoutRef.current = null; }
      wwPhaseRef.current = 'waiting';
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      playBeep('end');
      try {
        const uri: string = await WakeWordDetector.stopRecordingCommand();
        await sendAnchorAudio(uri);
      } catch (e: any) {
        showError('Wake-word stop: ' + String(e?.message ?? e));
        setStatus(anchorVadActiveRef.current ? 'listening' : 'idle');
      }
    }
  }

  // Repeatedly strips the trigger word (and surrounding punctuation) from the very
  // start/end of the transcript — the acoustic trigger word itself gets recorded as
  // part of the command audio (it's what ends the recording), so Whisper transcribes
  // it too; this removes it (and any repeats, if the user said it more than once).
  function stripTriggerWord(text: string): string {
    const word = wwTriggerWordRef.current.trim().toLowerCase();
    if (!word) return text.trim();
    let result = text.trim();
    let changed = true;
    while (changed) {
      changed = false;
      // strip stray outer punctuation first, so a trailing "привет," is seen as "привет"
      result = result.replace(/^[\s,.!?-]+/, '').replace(/[\s,.!?-]+$/, '');
      const lower = result.toLowerCase();
      if (lower.startsWith(word)) {
        result = result.slice(word.length);
        changed = true;
        continue;
      }
      if (lower.endsWith(word)) {
        result = result.slice(0, result.length - word.length);
        changed = true;
      }
    }
    return result.trim();
  }

  async function sendAnchorAudio(uri: string) {
    anchorProcessingRef.current = true;
    cancelledRef.current = false;
    const myTurn = ++turnGenRef.current;
    setStatus('processing');
    try {
      const formData = new FormData();
      formData.append('audio', { uri, name: 'voice.wav', type: 'audio/wav' } as any);
      const abort = new AbortController();
      abortControllerRef.current = abort;
      const sttRes = await fetch(`${serverUrl}/stt?language=${language}`, {
        method: 'POST',
        headers: apiHeaders(),
        body: formData,
        signal: abort.signal,
      });
      const { text: rawText } = await sttRes.json();
      if (!rawText) return;
      const text = stripTriggerWord(rawText);
      if (!text) return;
      appendMessage({ role: 'user', text });
      lastScreenChangeRef.current = Date.now();
      askStartedRef.current = true;
      const { text: claudeText, speech_text } = await askAndWait(text, 'voice', abort.signal);
      appendMessage({ role: 'claude', text: claudeText, speechText: speech_text });
      refreshSession();
      if (ttsEnabled) {
        setStatus('speaking');
        await speak(speech_text || claudeText);
      }
    } catch (e: any) {
      if (e?.name !== 'AbortError') showError('Error: ' + e);
    } finally {
      anchorProcessingRef.current = false;
      if (turnGenRef.current === myTurn) setStatus(anchorVadActiveRef.current ? 'listening' : 'idle');
    }
  }

  // ── Wake-word local-detector test screen ────────────────────────────────────
  async function wwRecordNext() {
    setWwRecording(true);
    try {
      const emb = await WakeWordDetector.recordSample(1800);
      const next = [...wwSamples, emb];
      setWwSamples(next);
      AsyncStorage.setItem(STORAGE_KEYS.wwReferences, JSON.stringify(next)).catch(() => {});
      setWwLog(prev => [`Образец ${next.length} записан`, ...prev]);
    } catch (e: any) {
      Alert.alert('Ошибка записи', String(e?.message ?? e));
    } finally {
      setWwRecording(false);
    }
  }

  function wwResetSamples() {
    setWwSamples([]);
    setWwLog([]);
    AsyncStorage.removeItem(STORAGE_KEYS.wwReferences).catch(() => {});
  }

  async function wwToggleListening() {
    if (wwListening) {
      try { await WakeWordDetector.stopListening(); } catch (e) {}
      setWwListening(false);
      setWwScore(null);
      return;
    }
    try {
      await WakeWordDetector.startListening(wwSamples, 200);
      setWwListening(true);
    } catch (e: any) {
      Alert.alert('Ошибка прослушки', String(e?.message ?? e));
    }
  }

  const wwOnTriggerRef = useRef(() => {});
  useEffect(() => { wwOnTriggerRef.current = wwOnTrigger; });

  useEffect(() => {
    const sub = WakeWordDetector.addScoreListener(({ score }) => {
      setWwScore(score);
      if (score >= wwThresholdRef.current) {
        setWwLog(prev => [`Сработало! score=${score.toFixed(3)}`, ...prev].slice(0, 20));
        if (anchorVadActiveRef.current && Date.now() >= wwCooldownUntilRef.current) {
          wwCooldownUntilRef.current = Date.now() + 1200;
          wwOnTriggerRef.current();
        }
      }
    });
    return () => sub.remove();
  }, []);

  function wwClose() {
    if (wwListening) { WakeWordDetector.stopListening().catch(() => {}); setWwListening(false); }
    setWwTestOpen(false);
  }

  // ── Manual recording ───────────────────────────────────────────────────────
  async function startRecording() {
    try {
      setError('');
      await Audio.requestPermissionsAsync();
      await Audio.setAudioModeAsync({ allowsRecordingIOS: true, playsInSilentModeIOS: true });
      const { recording } = await Audio.Recording.createAsync(Audio.RecordingOptionsPresets.HIGH_QUALITY);
      recordingRef.current = recording;
      setStatus('recording');
    } catch (e) {
      showError('Microphone error: ' + e);
    }
  }

  async function stopAndSend() {
    if (!recordingRef.current) return;
    await sendRecording();
  }

  function handlePress() {
    if (status === 'idle') startRecording();
    else if (status === 'recording') stopAndSend();
  }

  // ── UI ─────────────────────────────────────────────────────────────────────
  const buttonColor = {
    idle:       '#4A90E2',
    listening:  '#4AE27A',
    recording:  '#E24A4A',
    processing: '#888',
    speaking:   '#E2A84A',
  }[status];

  const buttonLabel = anchorVadMode ? {
    idle:       '⏸ VAD paused',
    listening:  `👂 Say "${wwTriggerWord}"...`,
    recording:  `Say "${wwTriggerWord}" to send`,
    processing: '⏳ Processing...',
    speaking:   '🔊 Speaking...',
  }[status] : {
    idle:       '🎤 Tap to speak',
    listening:  '👂 Listening...',
    recording:  '🔴 Speaking...',
    processing: '⏳ Processing...',
    speaking:   '🔊 Speaking...',
  }[status];

  if (pinMode === 'loading') {
    return <View style={styles.pinScreen}><ActivityIndicator color="#4AE27A" size="large" /></View>;
  }

  if (pinMode === 'setup' || pinMode === 'enter') {
    const isSetup = pinMode === 'setup';
    return (
      <KeyboardAvoidingView style={styles.pinScreen} behavior="padding">
        {/* Auto-lock can flip pinMode to 'enter' mid-wait (it doesn't check
            status) — without this, that switches to this whole other return
            branch and silently drops the KeepAwake below, exactly while
            still waiting on a response. */}
        {status === 'processing' && <KeepAwake />}
        {updateVersion && (
          <TouchableOpacity
            onPress={() => Linking.openURL('https://github.com/dim4ai/claude-wheel/releases/latest')}
            style={{ marginBottom: 32, borderWidth: 1, borderColor: '#4AE27A', borderRadius: 8, paddingHorizontal: 16, paddingVertical: 8, backgroundColor: '#1a2a1a' }}
          >
            <Text style={{ color: '#4AE27A', fontSize: 13, textAlign: 'center' }}>v{updateVersion} available — tap to download</Text>
          </TouchableOpacity>
        )}
        <Text style={styles.pinTitle}>{isSetup ? 'Set password' : 'Enter password'}</Text>
        <Text style={styles.pinSubtitle}>{isSetup ? 'Protects access to the app and connection data' : 'Claude Wheel'}</Text>
        <View style={styles.pinInputRow}>
          <TextInput
            style={[styles.pinInput, { flex: 1, marginBottom: 0 }]}
            value={pinInput}
            onChangeText={(v) => { setPinInput(v); setPinError(''); }}
            placeholder={isSetup ? 'New password' : 'Password'}
            placeholderTextColor="#555"
            secureTextEntry={!pinVisible}
            autoFocus
          />
          <TouchableOpacity style={styles.pinEye} onPress={() => setPinVisible(v => !v)}>
            <Text style={styles.pinEyeText}>{pinVisible ? '🙈' : '👁'}</Text>
          </TouchableOpacity>
        </View>
        {isSetup && (
          <TextInput
            style={styles.pinInput}
            value={pinConfirm}
            onChangeText={(v) => { setPinConfirm(v); setPinError(''); }}
            placeholder="Repeat password"
            placeholderTextColor="#555"
            secureTextEntry={!pinVisible}
          />
        )}
        {pinError ? <Text style={styles.pinError}>{pinError}</Text> : null}
        <TouchableOpacity style={[styles.pinBtn, pinInput.length < 4 && { opacity: 0.4 }]} onPress={isSetup ? setupPin : verifyPin} disabled={pinInput.length < 4}>
          <Text style={styles.pinBtnText}>{isSetup ? 'Set' : 'Login'}</Text>
        </TouchableOpacity>
      </KeyboardAvoidingView>
    );
  }

  return (
    <KeyboardAvoidingView style={styles.container} behavior={Platform.OS === 'ios' ? 'padding' : 'height'} onTouchStart={resetActivity}>
      {/* Also stay awake while actively waiting on a server response (status
          'processing'), even if the PIN auto-lock already kicked in — the
          wait can run well past lockTimeout, and losing the screen partway
          through is exactly what let the phone sleep through a real answer. */}
      {(pinMode === 'unlocked' || status === 'processing') && <KeepAwake />}
      <View style={styles.header} onLayout={e => setHeaderH(e.nativeEvent.layout.height)}>
        <TouchableOpacity onPress={() => { loadSessions(); setNewSessionName(''); setNewSessionDir(''); setDirEdited(false); setSessionsOpen(true); }}>
          <Text style={styles.title}>Claude Wheel <Text style={styles.version}>v{APP_VERSION}</Text></Text>
          {currentSession
            ? <Text style={styles.session}>{currentSession} ▾</Text>
            : <Text style={styles.session}>tap to select session ▾</Text>
          }
        </TouchableOpacity>
        <View style={styles.settingsBtnRow}>
          <TouchableOpacity style={styles.settingsBtn} onPress={() => { setTtsEnabled(v => { const next = !v; saveSettings({ ttsEnabled: next }); return next; }); }}>
            <Text style={styles.settingsBtnText}>{ttsEnabled ? '🔊' : '🔇'}</Text>
          </TouchableOpacity>
          <View style={{ alignItems: 'center' }}>
            <TouchableOpacity style={styles.settingsBtn} onPress={() => setCommandsMenuOpen(true)}>
              <Text style={[styles.settingsBtnText, { color: '#87AEBF', fontWeight: 'bold' }]}>C</Text>
            </TouchableOpacity>
            {weeklyUsagePct !== null && <Text style={styles.clockText}>{weeklyUsagePct}%</Text>}
          </View>
          <View style={{ alignItems: 'center' }}>
            <TouchableOpacity style={styles.settingsBtn} onPress={() => setSettingsOpen(true)}>
              <View style={styles.settingsBtnRow}>
                <View style={[styles.onlineDot, {
                  backgroundColor: serverOnline === null ? '#888' : serverVersionMismatch ? '#E2A44A' : serverOnline ? '#4AE27A' : '#E24A4A'
                }]} />
                <Text style={styles.settingsBtnText}>⚙️</Text>
              </View>
            </TouchableOpacity>
            <Text style={styles.clockText}>{currentTime}</Text>
          </View>
        </View>
      </View>

      {/* Quick commands dropdown */}
      <Modal visible={commandsMenuOpen} transparent animationType="fade" onRequestClose={() => setCommandsMenuOpen(false)}>
        <TouchableOpacity style={styles.commandsOverlay} activeOpacity={1} onPress={() => setCommandsMenuOpen(false)}>
          <View style={[styles.commandsSheet, { top: headerH + 8 }]}>
            <TouchableOpacity
              style={styles.commandsRow}
              onPress={() => { setCommandsMenuOpen(false); toggleAnchorVad(!anchorVadMode); }}
            >
              <Text style={styles.commandsRowText}>{anchorVadMode ? '🎤 Голос (стоп-слово)' : '👆 Ручной (тап)'}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.commandsRow, { borderBottomWidth: 0 }]}
              onPress={() => { setCommandsMenuOpen(false); sendTextContent('/compact'); }}
            >
              <Text style={styles.commandsRowText}>📦 Compact</Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Settings Modal */}
      <Modal visible={settingsOpen} transparent animationType="slide" onRequestClose={() => setSettingsOpen(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <ScrollView style={styles.modalSheet} onStartShouldSetResponder={() => true} keyboardShouldPersistTaps="handled">
            <Text style={styles.modalTitle}>Settings</Text>

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setSecBehaviour(v => !v)}>
              <Text style={styles.sectionHeaderText}>General {secBehaviour ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {secBehaviour && <>
              <View style={styles.settingRow}>
                <Text style={[styles.settingLabel, { flex: 1 }]}>Request locking</Text>
                <Switch value={sessionLocking} onValueChange={v => { setSessionLocking(v); AsyncStorage.setItem(STORAGE_KEYS.sessionLocking, String(v)).catch(() => {}); }} thumbColor={sessionLocking ? '#4AE27A' : '#888'} />
              </View>
              <View style={styles.settingRow}>
                <Text style={[styles.settingLabel, { flex: 1 }]}>Watchdog</Text>
                <Switch value={watchdogEnabled} onValueChange={v => { setWatchdogEnabled(v); AsyncStorage.setItem(STORAGE_KEYS.watchdogEnabled, String(v)).catch(() => {}); }} thumbColor={watchdogEnabled ? '#4AE27A' : '#888'} />
              </View>
              <TouchableOpacity style={styles.settingRow} onPress={() => setHapticOnHangOpen(v => !v)}>
                <Text style={styles.settingLabel}>Haptic on hang</Text>
                <Text style={styles.settingLabel}>{HAPTIC_OPTIONS.find(o => o.value === hapticOnHang)?.label ?? 'Off'} {hapticOnHangOpen ? '▲' : '▼'}</Text>
              </TouchableOpacity>
              {hapticOnHangOpen && HAPTIC_OPTIONS.map(o => (
                <TouchableOpacity key={o.value} style={styles.langRow} onPress={() => {
                  setHapticOnHang(o.value);
                  setHapticOnHangOpen(false);
                  AsyncStorage.setItem(STORAGE_KEYS.hapticOnHang, o.value).catch(() => {});
                  if (o.value !== 'none') {
                    const style = o.value === 'light'  ? Haptics.ImpactFeedbackStyle.Light
                                : o.value === 'medium' ? Haptics.ImpactFeedbackStyle.Medium
                                :                        Haptics.ImpactFeedbackStyle.Heavy;
                    Haptics.impactAsync(style);
                  }
                }}>
                  <Text style={styles.langLabel}>{o.label}</Text>
                  {hapticOnHang === o.value && <Text style={styles.langCheck}>✓</Text>}
                </TouchableOpacity>
              ))}
              <View style={styles.settingRow}>
                <Text style={[styles.settingLabel, { flex: 1 }]}>Hang timeout (sec)</Text>
                <TextInput
                  style={[styles.input, { width: 60, textAlign: 'right' }]}
                  keyboardType="number-pad"
                  value={String(hangTimeout)}
                  onChangeText={t => {
                    const v = parseInt(t) || 0;
                    setHangTimeout(v);
                    AsyncStorage.setItem(STORAGE_KEYS.hangTimeout, String(v)).catch(() => {});
                  }}
                />
              </View>
              <View style={styles.settingRow}>
                <Text style={[styles.settingLabel, { flex: 1 }]}>Font size</Text>
                <TextInput
                  style={[styles.input, { width: 60, textAlign: 'right' }]}
                  keyboardType="number-pad"
                  value={fontSizeText}
                  onChangeText={setFontSizeText}
                  onBlur={() => {
                    const v = Math.min(40, Math.max(8, parseInt(fontSizeText) || 15));
                    setFontSize(v); setFontSizeText(String(v));
                    AsyncStorage.setItem(STORAGE_KEYS.fontSize, String(v)).catch(() => {});
                  }}
                />
              </View>
              <View style={styles.settingRow}>
                <Text style={[styles.settingLabel, { flex: 1 }]}>Terminal lines</Text>
                <TextInput
                  style={[styles.input, { width: 60, textAlign: 'right' }]}
                  keyboardType="number-pad"
                  value={terminalLinesText}
                  onChangeText={setTerminalLinesText}
                  onBlur={() => {
                    const v = parseInt(terminalLinesText) || 10;
                    setTerminalLines(v); setTerminalLinesText(String(v));
                    AsyncStorage.setItem(STORAGE_KEYS.terminalLines, String(v)).catch(() => {});
                  }}
                />
              </View>
            </>}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setSecAudio(v => !v)}>
              <Text style={styles.sectionHeaderText}>Audio {secAudio ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {secAudio && <>
              <View style={styles.settingRow}>
                <Text style={styles.settingLabel}>Text-to-speech</Text>
                <Switch value={ttsEnabled} onValueChange={(v) => { setTtsEnabled(v); saveSettings({ ttsEnabled: v }); }} thumbColor={ttsEnabled ? '#4AE27A' : '#888'} />
              </View>
              <View style={styles.settingRow}>
                <Text style={styles.settingLabel}>Voice gender</Text>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <TouchableOpacity onPress={() => { setVoiceGender('female'); saveSettings({ voiceGender: 'female' }); }}
                    style={[styles.keyBtn, voiceGender === 'female' && { backgroundColor: '#4A90E2' }]}>
                    <Text style={styles.keyText}>♀</Text>
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => { setVoiceGender('male'); saveSettings({ voiceGender: 'male' }); }}
                    style={[styles.keyBtn, voiceGender === 'male' && { backgroundColor: '#4A90E2' }]}>
                    <Text style={styles.keyText}>♂</Text>
                  </TouchableOpacity>
                </View>
              </View>
              <View style={styles.settingRow}>
                <Text style={styles.settingLabel}>VAD</Text>
                <Switch value={anchorVadMode} onValueChange={toggleAnchorVad} thumbColor={anchorVadMode ? '#4AE27A' : '#888'} />
              </View>
              <TouchableOpacity style={styles.settingRow} onPress={async () => {
                const raw = await AsyncStorage.getItem(STORAGE_KEYS.wwReferences);
                if (raw) { try { setWwSamples(JSON.parse(raw)); } catch {} }
                setWwTestOpen(true);
              }}>
                <Text style={styles.settingLabel}>Слово активации</Text>
                <Text style={styles.settingLabel}>▶</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.settingRow} onPress={() => setHapticOpen(v => !v)}>
                <Text style={styles.settingLabel}>Haptic feedback</Text>
                <Text style={styles.settingLabel}>{HAPTIC_OPTIONS.find(o => o.value === hapticStyle)?.label} {hapticOpen ? '▲' : '▼'}</Text>
              </TouchableOpacity>
              {hapticOpen && HAPTIC_OPTIONS.map(o => (
                <TouchableOpacity key={o.value} style={styles.langRow} onPress={() => {
                  setHapticStyle(o.value); setHapticOpen(false); saveSettings({ hapticStyle: o.value });
                  if (o.value !== 'none') {
                    const style = o.value === 'light'  ? Haptics.ImpactFeedbackStyle.Light
                                : o.value === 'medium' ? Haptics.ImpactFeedbackStyle.Medium
                                :                        Haptics.ImpactFeedbackStyle.Heavy;
                    Haptics.impactAsync(style);
                  }
                }}>
                  <Text style={styles.langLabel}>{o.label}</Text>
                  {hapticStyle === o.value && <Text style={styles.langCheck}>✓</Text>}
                </TouchableOpacity>
              ))}
            </>}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setSecSecurity(v => !v)}>
              <Text style={styles.sectionHeaderText}>Security {secSecurity ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {secSecurity && <>
              <Text style={styles.label}>Lock after (min, 0 = never)</Text>
              <TextInput
                style={styles.input}
                value={String(lockTimeout)}
                onChangeText={v => {
                  const n = parseInt(v) || 0;
                  setLockTimeout(n);
                  saveSettings({ lockTimeout: n });
                }}
                keyboardType="numeric"
                placeholder="10"
                placeholderTextColor="#555"
              />
              <TouchableOpacity style={[styles.modalClose, { backgroundColor: '#1a1a3e', marginTop: 4 }]} onPress={() => { setChangePinOpen(true); setSettingsOpen(false); }}>
                <Text style={styles.modalCloseText}>🔑 Change password</Text>
              </TouchableOpacity>
            </>}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setSecConnection(v => !v)}>
              <Text style={styles.sectionHeaderText}>Connection {secConnection ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {secConnection && <>
              <View style={styles.settingRow}>
                <Text style={[styles.settingLabel, { flex: 1 }]} numberOfLines={1}>
                  Server: {servers.find(s => s.id === currentServerId)?.name ?? 'none configured'}
                </Text>
              </View>
              <TouchableOpacity style={styles.modalClose} onPress={() => { setServersOpen(true); setSettingsOpen(false); }}>
                <Text style={styles.modalCloseText}>🖥 Manage servers</Text>
              </TouchableOpacity>
              <Text style={styles.inputLabel}>STT API Key</Text>
              <TextInput
                style={styles.input}
                value={groqApiKey}
                onChangeText={setGroqApiKey}
                onEndEditing={() => saveSettings({ groqApiKey })}
                placeholder="optional, overrides server key"
                placeholderTextColor="#555"
                autoCapitalize="none"
              />
            </>}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setSecLanguage(v => !v)}>
              <Text style={styles.sectionHeaderText}>Language — {LANGUAGES.find(l => l.code === language)?.label} {secLanguage ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {secLanguage && LANGUAGES.map(l => (
              <TouchableOpacity key={l.code} style={styles.langRow} onPress={() => { setLanguage(l.code); saveSettings({ language: l.code }); }}>
                <Text style={styles.langLabel}>{l.label}</Text>
                {language === l.code && <Text style={styles.langCheck}>✓</Text>}
              </TouchableOpacity>
            ))}

            <TouchableOpacity style={styles.modalClose} onPress={() => setSettingsOpen(false)}>
              <Text style={styles.modalCloseText}>Close</Text>
            </TouchableOpacity>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Servers Modal */}
      <Modal visible={serversOpen} transparent animationType="slide" onRequestClose={() => setServersOpen(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <ScrollView style={styles.modalSheet} keyboardShouldPersistTaps="handled">
            <Text style={styles.modalTitle}>Servers</Text>

            {servers.map(s => (
              <View key={s.id} style={styles.sessionRow}>
                <TouchableOpacity style={{ flex: 1 }} onPress={() => { applyServer(s); setServersOpen(false); }}>
                  <Text style={styles.sessionName}>{s.id === currentServerId ? '🟢 ' : ''}{s.name}</Text>
                  <Text style={{ color: '#888', fontSize: 12 }} numberOfLines={1}>{s.url}</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => openEditServerForm(s)} style={styles.sessionCloseBtn}>
                  <Text style={{ color: '#4A90E2', fontSize: 16 }}>✎</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => deleteServerEntry(s.id)} style={styles.sessionCloseBtn}>
                  <Text style={styles.sessionCloseText}>✕</Text>
                </TouchableOpacity>
              </View>
            ))}
            {!servers.length && <Text style={{ color: '#555', paddingVertical: 8 }}>No servers yet</Text>}

            {!serverFormOpen && (
              <TouchableOpacity style={[styles.modalClose, { marginTop: 16 }]} onPress={openAddServerForm}>
                <Text style={styles.modalCloseText}>+ Add server</Text>
              </TouchableOpacity>
            )}

            {serverFormOpen && <>
              <View style={{ height: 8 }} />
              <Text style={styles.inputLabel}>Name</Text>
              <TextInput
                style={styles.input}
                value={serverFormName}
                onChangeText={setServerFormName}
                placeholder="e.g. Home server"
                placeholderTextColor="#555"
                autoCapitalize="none"
              />
              <Text style={styles.inputLabel}>Server URL</Text>
              <TextInput
                style={styles.input}
                value={serverFormUrl}
                onChangeText={setServerFormUrl}
                placeholder="https://your-domain.duckdns.org/agent"
                placeholderTextColor="#555"
                autoCapitalize="none"
                keyboardType="url"
              />
              <Text style={styles.inputLabel}>Server API Key</Text>
              <TextInput
                style={styles.input}
                value={serverFormApiKey}
                onChangeText={setServerFormApiKey}
                placeholder="your-server-api-key"
                placeholderTextColor="#555"
                autoCapitalize="none"
              />
              <Text style={styles.inputLabel}>Projects directory</Text>
              <TextInput
                style={styles.input}
                value={serverFormDir}
                onChangeText={setServerFormDir}
                placeholder="/home/user/projects"
                placeholderTextColor="#555"
                autoCapitalize="none"
              />
              <TouchableOpacity style={styles.modalClose} onPress={saveServerForm} disabled={!serverFormUrl.trim()}>
                <Text style={styles.modalCloseText}>{editingServerId ? 'Save changes' : 'Add'}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.modalClose, { backgroundColor: '#333', marginTop: 0 }]} onPress={() => setServerFormOpen(false)}>
                <Text style={styles.modalCloseText}>Cancel</Text>
              </TouchableOpacity>
            </>}

            <TouchableOpacity style={[styles.modalClose, { backgroundColor: '#333', marginTop: 16 }]} onPress={() => { setServersOpen(false); setServerFormOpen(false); setSettingsOpen(true); }}>
              <Text style={styles.modalCloseText}>Close</Text>
            </TouchableOpacity>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Change PIN Modal */}
      <Modal visible={changePinOpen} transparent animationType="slide" onRequestClose={() => setChangePinOpen(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <ScrollView style={styles.modalSheet} keyboardShouldPersistTaps="handled">
            <Text style={styles.modalTitle}>Change password</Text>
            <View style={styles.pinInputRow}>
              <TextInput
                style={[styles.pinInput, { flex: 1, marginBottom: 0 }]}
                value={currentPin}
                onChangeText={(v) => { setCurrentPin(v); setChangePinError(''); }}
                placeholder="Current password"
                placeholderTextColor="#555"
                secureTextEntry={!changePinVisible}
              />
              <TouchableOpacity style={styles.pinEye} onPress={() => setChangePinVisible(v => !v)}>
                <Text style={styles.pinEyeText}>{changePinVisible ? '🙈' : '👁'}</Text>
              </TouchableOpacity>
            </View>
            <View style={{ height: 12 }} />
            <View style={styles.pinInputRow}>
              <TextInput
                style={[styles.pinInput, { flex: 1, marginBottom: 0 }]}
                value={newPin}
                onChangeText={(v) => { setNewPin(v); setChangePinError(''); }}
                placeholder="New password"
                placeholderTextColor="#555"
                secureTextEntry={!changePinVisible}
              />
              <TouchableOpacity style={styles.pinEye} onPress={() => setChangePinVisible(v => !v)}>
                <Text style={styles.pinEyeText}>{changePinVisible ? '🙈' : '👁'}</Text>
              </TouchableOpacity>
            </View>
            <View style={{ height: 12 }} />
            <View style={styles.pinInputRow}>
              <TextInput
                style={[styles.pinInput, { flex: 1, marginBottom: 0 }]}
                value={newPinConfirm}
                onChangeText={(v) => { setNewPinConfirm(v); setChangePinError(''); }}
                placeholder="Repeat new password"
                placeholderTextColor="#555"
                secureTextEntry={!changePinVisible}
              />
              <TouchableOpacity style={styles.pinEye} onPress={() => setChangePinVisible(v => !v)}>
                <Text style={styles.pinEyeText}>{changePinVisible ? '🙈' : '👁'}</Text>
              </TouchableOpacity>
            </View>
            {changePinError ? <Text style={styles.pinError}>{changePinError}</Text> : null}
            <TouchableOpacity style={styles.pinBtn} onPress={changePin}>
              <Text style={styles.pinBtnText}>Save</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.modalClose, { backgroundColor: '#333', marginTop: 12 }]} onPress={() => { setChangePinOpen(false); setCurrentPin(''); setNewPin(''); setNewPinConfirm(''); setChangePinError(''); }}>
              <Text style={styles.modalCloseText}>Cancel</Text>
            </TouchableOpacity>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Rename Session Modal */}
      <Modal visible={renameSession !== null} transparent animationType="fade" onRequestClose={() => { setRenameSession(null); setRenameInput(''); }}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <View style={[styles.modalSheet, { padding: 24 }]}>
            <Text style={styles.modalTitle}>Rename session</Text>
            <TextInput
              style={styles.input}
              value={renameInput}
              onChangeText={setRenameInput}
              autoFocus
              autoCapitalize="none"
              placeholder="New name"
              placeholderTextColor="#555"
            />
            <TouchableOpacity
              style={[styles.pinBtn, (!renameInput.trim() || renameInput.trim() === renameSession) && { opacity: 0.4 }]}
              onPress={() => doRenameSession(renameSession!, renameInput.trim())}
              disabled={!renameInput.trim() || renameInput.trim() === renameSession}
            >
              <Text style={styles.pinBtnText}>Rename</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.modalClose, { marginTop: 8 }]} onPress={() => { setRenameSession(null); setRenameInput(''); }}>
              <Text style={styles.modalCloseText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Wake-word local-detector test modal */}
      <Modal visible={wwTestOpen} transparent animationType="slide" onRequestClose={wwClose}>
        <View style={styles.modalOverlay}>
          <View style={[styles.modalSheet, { padding: 24 }]}>
            <Text style={styles.modalTitle}>Слово активации</Text>
            <Text style={styles.inputLabel}>Слово (для вырезания из текста команды)</Text>
            <TextInput
              style={styles.input}
              value={wwTriggerWord}
              onChangeText={v => { setWwTriggerWord(v); wwTriggerWordRef.current = v.toLowerCase().trim(); }}
              onEndEditing={() => AsyncStorage.setItem(STORAGE_KEYS.wwTriggerWord, wwTriggerWord.toLowerCase().trim()).catch(() => {})}
              placeholder="привет"
              placeholderTextColor="#555"
              autoCapitalize="none"
            />
            <Text style={styles.settingLabel}>Образцов записано: {wwSamples.length}/{WW_SAMPLE_COUNT}</Text>
            <TouchableOpacity
              style={[styles.pinBtn, (wwRecording || wwListening) && { opacity: 0.4 }]}
              onPress={wwRecordNext}
              disabled={wwRecording || wwListening}
            >
              <Text style={styles.pinBtnText}>{wwRecording ? 'Запись...' : `Записать "${wwTriggerWord || 'привет'}" (1.8с)`}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.modalClose, { marginTop: 8 }]} onPress={wwResetSamples} disabled={wwListening}>
              <Text style={styles.modalCloseText}>Сбросить образцы</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.pinBtn, { marginTop: 16 }, wwSamples.length === 0 && { opacity: 0.4 }]}
              onPress={wwToggleListening}
              disabled={wwSamples.length === 0}
            >
              <Text style={styles.pinBtnText}>{wwListening ? 'Остановить прослушку' : 'Начать прослушку'}</Text>
            </TouchableOpacity>
            {wwListening && (
              <Text style={[styles.settingLabel, { marginTop: 8, fontSize: 20, textAlign: 'center' }]}>
                score: {wwScore !== null ? wwScore.toFixed(3) : '—'} {wwScore !== null && wwScore >= wwThreshold ? '✅' : ''}
              </Text>
            )}
            <Text style={styles.settingLabel}>Порог: {wwThreshold.toFixed(2)}</Text>
            <Slider
              style={{ width: '100%', height: 36 }}
              minimumValue={0.3}
              maximumValue={0.95}
              step={0.01}
              value={wwThreshold}
              onValueChange={(v: number) => { setWwThreshold(v); wwThresholdRef.current = v; }}
              onSlidingComplete={(v: number) => AsyncStorage.setItem(STORAGE_KEYS.wwThreshold, String(v)).catch(() => {})}
              minimumTrackTintColor="#4AE27A"
              maximumTrackTintColor="#555"
            />
            <ScrollView style={{ maxHeight: 150, marginTop: 12 }}>
              {wwLog.map((l, i) => <Text key={i} style={styles.settingLabel}>{l}</Text>)}
            </ScrollView>
            <TouchableOpacity style={[styles.modalClose, { marginTop: 16 }]} onPress={wwClose}>
              <Text style={styles.modalCloseText}>Закрыть</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Sessions Modal */}
      <Modal visible={sessionsOpen} transparent animationType="slide" onRequestClose={() => setSessionsOpen(false)}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <ScrollView style={styles.modalSheet} onStartShouldSetResponder={() => true} keyboardShouldPersistTaps="handled">
            <TouchableOpacity onPress={() => setServerDropdownOpen(v => !v)}>
              <Text style={styles.modalTitle}>
                🖥 {servers.find(s => s.id === currentServerId)?.name ?? 'No server'} {servers.length > 1 ? (serverDropdownOpen ? '▲' : '▼') : ''}
              </Text>
            </TouchableOpacity>
            {serverDropdownOpen && servers.map(s => (
              <TouchableOpacity
                key={s.id}
                style={styles.sessionRow}
                onPress={() => {
                  applyServer(s);
                  setServerDropdownOpen(false);
                  loadSessions({ url: s.url, apiKey: s.apiKey });
                }}
              >
                <Text style={styles.sessionName}>{s.id === currentServerId ? '🟢 ' : '   '}{s.name}</Text>
              </TouchableOpacity>
            ))}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setSessionsExpanded(v => !v)}>
              <Text style={styles.sectionHeaderText}>Claude sessions {sessionsExpanded ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {sessionsExpanded && sessionsList.map(s => (
              <View key={s.name} style={styles.sessionRow}>
                <TouchableOpacity style={{ flex: 1 }} onPress={() => switchSession(s.name)} onLongPress={() => { setRenameSession(s.name); setRenameInput(s.name); }}>
                  <Text style={[styles.sessionName, s.name === currentSession && styles.sessionActive]}>
                    {s.name === currentSession ? '▶ ' : '   '}{s.name}
                  </Text>
                  <Text style={styles.sessionDir}>{s.running ? '🟢 running' : '⚪ stopped'}</Text>
                </TouchableOpacity>
                {s.name === currentSession ? (<>
                  {s.running && (
                    <TouchableOpacity onPress={() => stopSession(s.name)} style={styles.sessionCloseBtn}>
                      <Text style={styles.sessionStopText}>⏹</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity onPress={() => recreateSession(s.name)} style={styles.sessionCloseBtn}>
                    <Text style={styles.sessionRecreateText}>↻</Text>
                  </TouchableOpacity>
                </>) : (
                  <TouchableOpacity onPress={() => closeSession(s.name)} style={styles.sessionCloseBtn}>
                    <Text style={styles.sessionCloseText}>✕</Text>
                  </TouchableOpacity>
                )}
              </View>
            ))}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setNewSessionExpanded(v => !v)}>
              <Text style={styles.sectionHeaderText}>New Claude session {newSessionExpanded ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {newSessionExpanded && <>
              <TextInput
                style={styles.input}
                value={newSessionName}
                onChangeText={(v) => {
                  setNewSessionName(v);
                  if (!dirEdited) setNewSessionDir(projectsDir ? `${projectsDir.trim()}/${v}` : '');
                }}
                placeholder="Session name"
                placeholderTextColor="#555"
                autoCapitalize="none"
              />
              <View style={styles.pinInputRow}>
                <TextInput
                  style={[styles.input, { flex: 1, marginBottom: 0 }]}
                  value={newSessionDir}
                  onChangeText={(v) => { setNewSessionDir(v); setDirEdited(true); }}
                  placeholder="Directory"
                  placeholderTextColor="#555"
                  autoCapitalize="none"
                />
                <TouchableOpacity style={styles.pinEye} onPress={openFolderPicker}>
                  <Text style={styles.pinEyeText}>📁</Text>
                </TouchableOpacity>
              </View>
              <View style={styles.settingRow}>
                <Text style={styles.settingLabel}>Use template: conversation + lab</Text>
                <Switch value={projectMode} onValueChange={setProjectMode} thumbColor={projectMode ? '#4AE27A' : '#888'} />
              </View>
              <View style={styles.settingRow}>
                <Text style={styles.settingLabel}>Save conversation log</Text>
                <Switch value={logConversation} onValueChange={setLogConversation} thumbColor={logConversation ? '#4AE27A' : '#888'} />
              </View>
              {sessionError ? <Text style={styles.pinError}>{sessionError}</Text> : null}
              <TouchableOpacity style={styles.modalClose} onPress={createSession} disabled={creatingSession}>
                {creatingSession
                  ? <ActivityIndicator color="#fff" />
                  : <Text style={styles.modalCloseText}>+ Create</Text>
                }
              </TouchableOpacity>
            </>}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setShellSessionsExpanded(v => !v)}>
              <Text style={styles.sectionHeaderText}>Shell sessions {shellSessionsExpanded ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {shellSessionsExpanded && (
              shellSessionsList.length === 0
                ? <Text style={[styles.sessionDir, { paddingHorizontal: 16, paddingVertical: 8 }]}>No shell sessions</Text>
                : shellSessionsList.map(s => (
                  <View key={s.name} style={styles.shellSessionRow}>
                    <TouchableOpacity style={{ flex: 1 }} onPress={() => openShellLikeSession(s.name)}>
                      <Text style={styles.sessionName}>🟢 {s.name}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => killShellSession(s.name)} style={styles.sessionCloseBtn}>
                      <Text style={styles.sessionCloseText}>✕</Text>
                    </TouchableOpacity>
                  </View>
                ))
            )}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setNewShellSessionExpanded(v => !v)}>
              <Text style={styles.sectionHeaderText}>New Shell session {newShellSessionExpanded ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {newShellSessionExpanded && <>
              <TextInput
                style={styles.input}
                value={newShellSessionName}
                onChangeText={setNewShellSessionName}
                placeholder="Session name"
                placeholderTextColor="#555"
                autoCapitalize="none"
              />
              <TouchableOpacity style={styles.modalClose} onPress={async () => {
                const name = newShellSessionName.trim();
                if (!name) return;
                setCreatingShellSession(true);
                try {
                  await fetch(`${serverUrl}/shell-create`, {
                    method: 'POST',
                    headers: apiHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ name, dir: projectsDir }),
                  });
                  setNewShellSessionName('');
                  setNewShellSessionExpanded(false);
                  await loadSessions();
                } finally {
                  setCreatingShellSession(false);
                }
              }} disabled={creatingShellSession}>
                {creatingShellSession
                  ? <ActivityIndicator color="#fff" />
                  : <Text style={styles.modalCloseText}>+ Create</Text>
                }
              </TouchableOpacity>
            </>}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => setSshConnectionsExpanded(v => !v)}>
              <Text style={styles.sectionHeaderText}>SSH connections {sshConnectionsExpanded ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {sshConnectionsExpanded && (
              sshConnections.length === 0
                ? <Text style={[styles.sessionDir, { paddingHorizontal: 16, paddingVertical: 8 }]}>No saved SSH connections</Text>
                : sshConnections.map(c => (
                  <View key={c.id} style={styles.shellSessionRow}>
                    <TouchableOpacity
                      style={{ flex: 1 }}
                      onPress={() => connectSsh(c)}
                      onLongPress={() => startEditSsh(c)}
                      disabled={connectingSshId === c.id}
                    >
                      <Text style={styles.sessionName}>{c.name}</Text>
                      <Text style={styles.sessionDir}>{c.user}@{c.host}:{c.port || 22}</Text>
                    </TouchableOpacity>
                    {connectingSshId === c.id
                      ? <ActivityIndicator color="#fff" style={{ marginHorizontal: 12 }} />
                      : <TouchableOpacity
                          onPress={() => c.connected ? disconnectSsh(c) : undefined}
                          style={styles.sessionCloseBtn}
                          disabled={!c.connected}
                        >
                          <Text style={{ fontSize: 16 }}>{c.connected ? '🟢' : '⚪'}</Text>
                        </TouchableOpacity>
                    }
                    <TouchableOpacity onPress={() => deleteSshConnection(c)} style={styles.sessionCloseBtn}>
                      <Text style={styles.sessionCloseText}>✕</Text>
                    </TouchableOpacity>
                  </View>
                ))
            )}

            <TouchableOpacity style={styles.sectionHeader} onPress={() => (newSshExpanded ? resetSshForm() : setNewSshExpanded(true))}>
              <Text style={styles.sectionHeaderText}>{sshEditId ? 'Edit SSH connection' : 'New SSH connection'} {newSshExpanded ? '▲' : '▼'}</Text>
            </TouchableOpacity>
            {newSshExpanded && <>
              <TextInput
                style={styles.input}
                value={sshFormName}
                onChangeText={setSshFormName}
                placeholder="Name"
                placeholderTextColor="#555"
                autoCapitalize="none"
              />
              <View style={{ flexDirection: 'row' }}>
                <TextInput
                  style={[styles.input, { flex: 1, marginRight: 8 }]}
                  value={sshFormHost}
                  onChangeText={setSshFormHost}
                  placeholder="Host / IP"
                  placeholderTextColor="#555"
                  autoCapitalize="none"
                  keyboardType="url"
                />
                <TextInput
                  style={[styles.input, { width: 80 }]}
                  value={sshFormPort}
                  onChangeText={setSshFormPort}
                  placeholder="22"
                  placeholderTextColor="#555"
                  keyboardType="number-pad"
                />
              </View>
              <TextInput
                style={styles.input}
                value={sshFormUser}
                onChangeText={setSshFormUser}
                placeholder="User"
                placeholderTextColor="#555"
                autoCapitalize="none"
              />
              <TextInput
                style={styles.input}
                value={sshFormPassword}
                onChangeText={setSshFormPassword}
                placeholder={sshEditId ? 'Password (leave blank to keep current)' : 'Password'}
                placeholderTextColor="#555"
                autoCapitalize="none"
                secureTextEntry
              />
              <TouchableOpacity style={[styles.modalClose, { backgroundColor: '#333' }]} onPress={testSshConnection} disabled={testingSsh}>
                {testingSsh
                  ? <ActivityIndicator color="#fff" />
                  : <Text style={styles.modalCloseText}>Test connection</Text>
                }
              </TouchableOpacity>
              {sshTestResult && <Text style={{ color: sshTestResult.startsWith('Подключение') ? '#4AE27A' : '#ff6b6b', paddingHorizontal: 4, paddingBottom: 8 }}>{sshTestResult}</Text>}
              <TouchableOpacity style={styles.modalClose} onPress={saveSshConnection} disabled={savingSsh}>
                {savingSsh
                  ? <ActivityIndicator color="#fff" />
                  : <Text style={styles.modalCloseText}>{sshEditId ? 'Save' : '+ Create'}</Text>
                }
              </TouchableOpacity>
            </>}

            <TouchableOpacity style={[styles.modalClose, { backgroundColor: '#333', marginTop: 16 }]} onPress={() => setSessionsOpen(false)}>
              <Text style={styles.modalCloseText}>Close</Text>
            </TouchableOpacity>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={folderPickerOpen} transparent animationType="slide" onRequestClose={() => setFolderPickerOpen(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalSheet}>
            <Text style={styles.modalTitle}>Choose folder</Text>
            <Text style={{ color: '#888', fontSize: 13, marginBottom: 12 }} numberOfLines={1}>{folderPickerPath}</Text>
            {folderPickerLoading ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <ScrollView style={{ maxHeight: 320 }}>
                {folderPickerParent !== null && folderPickerPath !== folderPickerFloorRef.current && (
                  <TouchableOpacity style={styles.sessionRow} onPress={() => loadFolderPicker(folderPickerParent!)}>
                    <Text style={styles.sessionName}>⬆ ..</Text>
                  </TouchableOpacity>
                )}
                {folderPickerDirs.map(name => (
                  <TouchableOpacity key={name} style={styles.sessionRow} onPress={() => loadFolderPicker(`${folderPickerPath}/${name}`)}>
                    <Text style={styles.sessionName}>📁 {name}</Text>
                  </TouchableOpacity>
                ))}
                {!folderPickerDirs.length && !folderPickerLoading && (
                  <Text style={{ color: '#555', paddingVertical: 12 }}>No subfolders</Text>
                )}
              </ScrollView>
            )}
            {folderPickerError ? <Text style={styles.pinError}>{folderPickerError}</Text> : null}
            <TouchableOpacity style={styles.modalClose} onPress={chooseFolderPickerResult}>
              <Text style={styles.modalCloseText}>✓ Use this folder</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.modalClose, { backgroundColor: '#333', marginTop: 0 }]} onPress={() => setFolderPickerOpen(false)}>
              <Text style={styles.modalCloseText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Horizontal pager: page 0 = Claude chat, pages 1+ = shell sessions */}
      <ScrollView
        ref={pagerRef}
        horizontal
        pagingEnabled
        scrollEnabled={!keyboardVisible}
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1 }}
        contentContainerStyle={{ height: '100%' }}
        onMomentumScrollEnd={e => {
          const idx = Math.round(e.nativeEvent.contentOffset.x / screenWidth);
          currentPageIndexRef.current = idx;
          setCurrentPageIndex(idx);
          const shellName = openShellSessionsRef.current[idx - 1];
          if (shellName) {
            if (shellAutoScroll.current[shellName] !== false) setTimeout(() => shellTerminalRefs.current[shellName]?.scrollToEnd({ animated: false }), 100);
            setTimeout(() => shellKeysScrollRefs.current[shellName]?.scrollToEnd({ animated: false }), 100);
          }
        }}
      >
        {/* Page 0: Claude chat */}
        <View style={{ width: screenWidth, flex: 1 }}>
          <ScrollView ref={messagesScrollRef} style={styles.messages} contentContainerStyle={{ padding: 12 }} onScrollBeginDrag={Keyboard.dismiss} keyboardShouldPersistTaps="handled" onContentSizeChange={() => messagesScrollRef.current?.scrollToEnd({ animated: false })}>
            {messages.map((msg, i) => (
              <View key={i} style={[styles.bubble, msg.role === 'user' ? styles.userBubble : styles.claudeBubble]}>
                <Text style={[styles.bubbleText, { fontSize }]}>{msg.text}</Text>
                {msg.role === 'claude' && (
                  <View style={styles.claudeActionsRow}>
                    <View style={{ flex: 1 }} />
                    <TouchableOpacity onPress={() => speakMessage(msg.speechText ?? msg.text)} style={styles.speakBtn}>
                      <Text style={styles.copyBtnText}>🔊</Text>
                    </TouchableOpacity>
                    <View style={{ flex: 1, alignItems: 'flex-end' }}>
                      <TouchableOpacity onPress={() => Clipboard.setStringAsync(msg.text)} style={styles.copyBtn}>
                        <Text style={styles.copyBtnText}>⎘</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                )}
                {msg.role === 'user' && (
                  <TouchableOpacity onPress={() => sendTextContent(msg.text)} style={styles.copyBtn}>
                    <Text style={styles.copyBtnText}>↺</Text>
                  </TouchableOpacity>
                )}
              </View>
            ))}
          </ScrollView>

          {error ? <Text style={styles.error}>{error}</Text> : null}

          <TouchableOpacity style={[styles.terminalToggle, sessionHung && { backgroundColor: '#5a1a1a' }]} onPress={toggleTerminal} onLayout={e => setTerminalToggleH(e.nativeEvent.layout.height)}>
            <Text style={[styles.terminalToggleText, sessionHung && { color: '#E24A4A' }]}>{terminalOpen ? '▲ Terminal' : '▼ Terminal'}</Text>
          </TouchableOpacity>

          {terminalOpen && (
            <View style={styles.terminalBlock}>
              <ScrollView
                ref={terminalScrollRef}
                style={[styles.terminalScroll, { height: Math.min(
                  terminalLines * (fontSize + 3),
                  screenHeight - insets.top - insets.bottom - headerH - terminalToggleH - terminalKeysH - belowTerminalH - 24
                )}]}
                onScroll={({ nativeEvent: e }) => {
                  terminalSavedOffset.current = e.contentOffset.y;
                }}
                scrollEventThrottle={100}
                onContentSizeChange={() => {
                  if (terminalAtBottom.current) {
                    terminalScrollRef.current?.scrollToEnd({ animated: false });
                  } else if (terminalSavedOffset.current !== null) {
                    terminalScrollRef.current?.scrollTo({ y: terminalSavedOffset.current, animated: false });
                  }
                }}
                onScrollBeginDrag={() => { terminalAtBottom.current = false; }}
                onScrollEndDrag={({ nativeEvent: e }) => {
                  terminalAtBottom.current = e.layoutMeasurement.height + e.contentOffset.y >= e.contentSize.height - 20;
                }}
                onMomentumScrollEnd={({ nativeEvent: e }) => {
                  terminalAtBottom.current = e.layoutMeasurement.height + e.contentOffset.y >= e.contentSize.height - 20;
                }}
              >
                <Text style={[styles.terminalText, { fontSize }]}>{screenLines.join('\n')}</Text>
              </ScrollView>
              <View style={styles.terminalKeysFit} onLayout={e => setTerminalKeysH(e.nativeEvent.layout.height)}>
                <TouchableOpacity style={styles.terminalKeyFitBtn} onPress={() => sendKey('Escape')}>
                  <Text style={styles.terminalKeyFitText}>Esc</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.terminalKeyFitBtn} onPress={() => {
                  terminalAtBottom.current = true;
                  terminalScrollRef.current?.scrollToEnd({ animated: true });
                }}>
                  <Text style={styles.terminalKeyFitText}>⏬︎</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.terminalKeyFitBtn} onPress={() => sendKey('Up')}>
                  <Text style={styles.terminalKeyFitText}>↑</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.terminalKeyFitBtn} onPress={() => sendKey('Down')}>
                  <Text style={styles.terminalKeyFitText}>↓</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.terminalKeyFitBtn} onPress={() => sendKey('Enter')}>
                  <Text style={styles.terminalKeyFitText}>↵</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          <View onLayout={e => setBelowTerminalH(e.nativeEvent.layout.height)}>
            <View style={styles.textInputRow}>
              <TextInput
                style={[styles.textInputField, { fontSize }]}
                value={textInput}
                onChangeText={t => {
                  setTextInput(t);
                  if (t && terminalOpen) {
                    terminalAtBottom.current = true;
                    terminalScrollRef.current?.scrollToEnd({ animated: true });
                  }
                }}
                placeholder="Type a message..."
                placeholderTextColor="#555"
                multiline
                maxLength={2000}
              />
              {status === 'processing' || status === 'speaking'
                ? <TouchableOpacity style={[styles.textSendBtn, { backgroundColor: '#8B3A3A' }]} onPress={cancelProcessing}>
                    <Text style={styles.textSendBtnText}>✕</Text>
                  </TouchableOpacity>
                : <TouchableOpacity
                    style={[styles.textSendBtn, !textInput.trim() && { opacity: 0.4 }]}
                    onPress={sendText}
                    disabled={!textInput.trim()}
                  >
                    <Text style={styles.textSendBtnText}>↑</Text>
                  </TouchableOpacity>
              }
            </View>

            {!keyboardVisible && !anchorVadMode && (
              <View style={[styles.buttonRow, { marginBottom: insets.bottom + 1 }]}>
                <TouchableOpacity
                  style={[styles.button, { backgroundColor: buttonColor, flex: 1 }]}
                  onPress={handlePress}
                  disabled={status === 'processing' || status === 'speaking'}
                >
                  {status === 'processing'
                    ? <ActivityIndicator color="#fff" />
                    : <Text style={styles.buttonText}>{buttonLabel}</Text>
                  }
                </TouchableOpacity>
              </View>
            )}

            {!keyboardVisible && anchorVadMode && (
              <View style={{ marginBottom: insets.bottom + 1 }}>
                <View style={[styles.vadRow, { marginBottom: 4 }]}>
                  <View style={[styles.vadIndicator, { backgroundColor: buttonColor, flex: 1 }]}>
                    {status === 'processing'
                      ? <ActivityIndicator color="#fff" />
                      : <Text style={styles.buttonText}>{buttonLabel}</Text>
                    }
                  </View>
                  {status === 'recording' && (
                    <TouchableOpacity
                      onPress={async () => {
                        if (wwRecordingTimeoutRef.current) { clearTimeout(wwRecordingTimeoutRef.current); wwRecordingTimeoutRef.current = null; }
                        wwPhaseRef.current = 'waiting';
                        try { await WakeWordDetector.stopRecordingCommand(); } catch (e) {}
                        setStatus('listening');
                      }}
                      style={{ backgroundColor: '#8B3A3A', borderRadius: 999, width: 52, height: 52, marginLeft: 8, justifyContent: 'center', alignItems: 'center' }}
                    >
                      <Text style={{ color: '#fff', fontSize: 18, fontWeight: 'bold' }}>✕</Text>
                    </TouchableOpacity>
                  )}
                </View>

              </View>
            )}
          </View>
        </View>

        {/* Pages 1+: Shell sessions */}
        {openShellSessions.map((name) => (
          <View key={name} style={{ width: screenWidth, flex: 1 }}>
            {/* Shell page header */}
            <View style={styles.shellPageHeader}>
              <Text style={styles.shellPageTitle}>{name}</Text>
              <TouchableOpacity onPress={() => {
                setOpenShellSessions(prev => prev.filter(n => n !== name));
                pagerRef.current?.scrollTo({ x: 0, animated: true });
                setCurrentPageIndex(0);
              }}>
                <Text style={styles.shellPageClose}>✕</Text>
              </TouchableOpacity>
            </View>

            {/* Terminal output — fills all available space */}
            <ScrollView
              ref={r => { shellTerminalRefs.current[name] = r; }}
              style={[styles.shellTerminal, { flex: 1 }]}
              contentContainerStyle={{ padding: 8, paddingBottom: fontSize * 1.5 }}
              onContentSizeChange={() => { if (shellAutoScroll.current[name] !== false) shellTerminalRefs.current[name]?.scrollToEnd({ animated: false }); }}
              onScrollEndDrag={({ nativeEvent: e }) => {
                const atBottom = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 20;
                if (atBottom) {
                  shellAutoScroll.current[name] = true;
                } else {
                  shellAutoScroll.current[name] = false;
                  if (e.contentOffset.y <= 0 && (shellLineCounts.current[name] ?? 80) < 2000) {
                    shellLineCounts.current[name] = 2000;
                    fetch(`${serverUrl}/shell-screen?session=${encodeURIComponent(name)}&count=2000`, {
                      headers: apiHeaders(),
                    }).then(r => r.json()).then(data => {
                      setShellScreens(prev => ({ ...prev, [name]: (data.screen ?? '').trimEnd() }));
                    }).catch(() => {});
                  }
                }
              }}
              onMomentumScrollEnd={({ nativeEvent: e }) => {
                const atBottom = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 20;
                if (atBottom) shellAutoScroll.current[name] = true;
              }}
            >
              {(() => {
                const screen = shellScreens[name] ?? '';
                const cursor = shellCursors[name];
                if (!cursor) return <Text selectable style={[styles.terminalText, { fontSize }]}>{screen}</Text>;
                const lines = screen.split('\n');
                const offset = Math.max(0, cursor.totalLines - cursor.paneHeight);
                const cy = offset + cursor.y;
                const before = lines.slice(0, cy).join('\n') + (cy > 0 ? '\n' : '');
                const curLine = lines[cy] ?? '';
                const cx = cursor.x;
                const lineBeforeCursor = curLine.slice(0, cx);
                const curChar = curLine[cx] ?? ' ';
                const lineAfterCursor = curLine.slice(cx + 1);
                const after = cy < lines.length - 1 ? '\n' + lines.slice(cy + 1).join('\n') : '';
                return (
                  <Text selectable style={[styles.terminalText, { fontSize }]}>
                    {before}
                    {lineBeforeCursor}
                    <Text style={{ backgroundColor: '#4a9eff', color: '#000' }}>{curChar}</Text>
                    {lineAfterCursor}
                    {after}
                  </Text>
                );
              })()}
            </ScrollView>

            {/* Special keys row */}
            <ScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              style={{ flexGrow: 0 }}
              contentContainerStyle={styles.terminalKeys}
              ref={r => {
                shellKeysScrollRefs.current[name] = r;
                if (r && !shellKeysScrolledRef.current[name]) {
                  shellKeysScrolledRef.current[name] = true;
                  setTimeout(() => r.scrollToEnd({ animated: false }), 300);
                }
              }}
            >
              {(['Alt', 'Ctrl', 'Shift', '↓', '↑', '←', '→', '↵', '⏬︎', 'Tab'] as const).map(label => {
                const mods = shellModifiers[name] ?? { ctrl: false, alt: false, shift: false };
                const isModifier = label === 'Ctrl' || label === 'Alt' || label === 'Shift';
                const isActive = (label === 'Ctrl' && mods.ctrl) || (label === 'Alt' && mods.alt) || (label === 'Shift' && mods.shift);
                return (
                  <TouchableOpacity key={label} style={[styles.keyBtn, { paddingHorizontal: 14 }, isActive && { backgroundColor: '#4A90E2' }]} onPress={() => {
                    if (isModifier) {
                      const mod = label.toLowerCase() as 'ctrl' | 'alt' | 'shift';
                      setShellModifiers(prev => {
                        const cur = prev[name] ?? { ctrl: false, alt: false, shift: false };
                        return { ...prev, [name]: { ...cur, [mod]: !cur[mod] } };
                      });
                      shellKeyboardRefs.current[name]?.focus();
                    } else if (label === '↵') {
                      sendShellInput(name, '', 'Enter');
                    } else if (label === '⏬︎') {
                      shellAutoScroll.current[name] = true;
                      shellTerminalRefs.current[name]?.scrollToEnd({ animated: true });
                    } else {
                      sendShellInput(name, '', label === '↑' ? 'Up' : label === '↓' ? 'Down' : label === '←' ? 'Left' : label === '→' ? 'Right' : 'Tab');
                    }
                  }}>
                    <Text style={[styles.keyText, { fontSize: 14 }]}>{label}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>

            {/* Invisible TextInput + keyboard toggle */}
            <TextInput
              ref={r => { shellKeyboardRefs.current[name] = r; }}
              style={{ opacity: 0, height: 0, width: 0 }}
              value={shellInputs[name] ?? ''}
              onChangeText={text => onShellInputChange(name, text)}
              onKeyPress={({ nativeEvent }) => {
                const key = nativeEvent.key;
                const mods = shellModifiers[name] ?? { ctrl: false, alt: false, shift: false };
                if (key === 'Backspace') {
                  sendShellInput(name, '\x7f', undefined, true);
                  return;
                }
                if (mods.ctrl || mods.alt || mods.shift) {
                  shellModConsumedRef.current[name] = true;
                  if (mods.ctrl) {
                    if (key.toLowerCase() === 'v') {
                      Clipboard.getStringAsync().then(text => {
                        if (text) sendShellInput(name, text, undefined, true);
                      });
                    } else {
                      sendShellInput(name, '', `C-${key.toLowerCase()}`);
                    }
                  } else if (mods.alt) {
                    sendShellInput(name, '', `M-${key.toLowerCase()}`);
                  } else if (mods.shift) {
                    const shiftMap: {[k: string]: string} = {
                      '1':'!','2':'@','3':'#','4':'$','5':'%',
                      '6':'^','7':'&','8':'*','9':'(','0':')',
                      '-':'_','=':'+','[':'{',']':'}','\\':'|',
                      ';':':','\'':'"',',':'<','.':'>','/':'?','`':'~',
                    };
                    sendShellInput(name, shiftMap[key] ?? key.toUpperCase(), undefined, true);
                  }
                  setShellModifiers(prev => ({ ...prev, [name]: { ctrl: false, alt: false, shift: false } }));
                }
              }}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              blurOnSubmit={false}
            />
            {!keyboardVisible && (
              <TouchableOpacity
                style={{ backgroundColor: '#4A90E2', borderRadius: 10, marginHorizontal: 8, marginBottom: insets.bottom + 8, height: 40, alignItems: 'center', justifyContent: 'center' }}
                onPress={() => shellKeyboardRefs.current[name]?.focus()}
              >
                <Text style={styles.textSendBtnText}>⌨️</Text>
              </TouchableOpacity>
            )}
          </View>
        ))}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container:          { flex: 1, backgroundColor: '#1a1a2e', paddingTop: 60 },
  header:             { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, marginBottom: 12 },
  title:              { color: '#fff', fontSize: 22, fontWeight: 'bold' },
  version:            { color: '#555', fontSize: 13, fontWeight: 'normal' },
  session:            { color: '#4AE27A', fontSize: 18, marginTop: 2 },
  settingsBtn:        { padding: 8 },
  settingsBtnRow:     { flexDirection: 'row', alignItems: 'center', gap: 6 },
  settingsBtnText:    { fontSize: 24, color: '#fff' },
  onlineDot:          { width: 10, height: 10, borderRadius: 5 },
  commandsOverlay:    { flex: 1, backgroundColor: 'rgba(0,0,0,0.3)' },
  commandsSheet:      { position: 'absolute', right: 16, backgroundColor: '#1a1a2e', borderRadius: 12, minWidth: 220, overflow: 'hidden' },
  commandsRow:        { paddingVertical: 14, paddingHorizontal: 16, borderBottomWidth: 1, borderBottomColor: '#2a2a4e' },
  commandsRowText:    { color: '#fff', fontSize: 16 },
  modalOverlay:       { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalSheet:         { backgroundColor: '#1a1a2e', borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 24, maxHeight: '85%' },
  modalTitle:         { color: '#fff', fontSize: 18, fontWeight: 'bold', marginBottom: 20 },
  label:              { color: '#aaa', fontSize: 13, marginBottom: 6, marginTop: 8 },
  sectionHeader:      { marginBottom: 4, marginTop: 12, borderBottomWidth: 1, borderBottomColor: '#2a2a4e', paddingBottom: 8 },
  sectionHeaderText:  { color: '#4AE27A', fontSize: 22, fontWeight: 'bold', letterSpacing: 1 },
  inputLabel:         { color: '#aaa', fontSize: 13, marginBottom: 4 },
  input:              { backgroundColor: '#2a2a4e', color: '#fff', borderRadius: 8, padding: 12, marginBottom: 16, fontSize: 14 },
  settingRow:         { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 },
  settingLabel:       { color: '#fff', fontSize: 16 },
  modalClose:         { backgroundColor: '#2a2a4e', borderRadius: 10, padding: 14, alignItems: 'center', marginTop: 8, marginBottom: 24 },
  modalCloseText:     { color: '#fff', fontSize: 16 },
  sessionRow:         { flexDirection: 'row', alignItems: 'center', paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#2a2a4e' },
  shellSessionRow:    { flexDirection: 'row', alignItems: 'center', paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#2a2a4e' },
  sessionName:        { color: '#fff', fontSize: 16 },
  sessionActive:      { color: '#4AE27A', fontWeight: 'bold' },
  sessionDir:         { color: '#888', fontSize: 12, marginTop: 2 },
  sessionCloseBtn:      { padding: 8 },
  sessionCloseText:     { color: '#8B3A3A', fontSize: 18 },
  sessionRecreateText:  { color: '#4A90E2', fontSize: 22 },
  sessionStopText:      { color: '#E2A84A', fontSize: 18 },
  langRow:            { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#2a2a4e' },
  langLabel:          { color: '#fff', fontSize: 15 },
  langCheck:          { color: '#4AE27A', fontSize: 18, fontWeight: 'bold' },
  messages:           { flex: 1 },
  bubble:             { borderRadius: 12, padding: 10, marginBottom: 8, maxWidth: '80%' },
  copyBtn:            { alignSelf: 'flex-end', opacity: 0.5 },
  copyBtnText:        { color: '#fff', fontSize: 18 },
  claudeActionsRow:   { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  speakBtn:           { opacity: 0.5, paddingHorizontal: 6 },
  userBubble:         { backgroundColor: '#4A90E2', alignSelf: 'flex-end' },
  claudeBubble:       { backgroundColor: '#2a2a4e', alignSelf: 'flex-start' },
  bubbleText:         { color: '#fff', fontSize: 15 },
  clockText:          { color: '#888', fontSize: 16, fontVariant: ['tabular-nums'] },
  pinScreen:          { flex: 1, backgroundColor: '#0f0f1a', alignItems: 'center', justifyContent: 'center', padding: 32 },
  pinTitle:           { color: '#4AE27A', fontSize: 24, fontWeight: 'bold', marginBottom: 8 },
  pinSubtitle:        { color: '#888', fontSize: 14, marginBottom: 32, textAlign: 'center' },
  pinInput:           { width: '100%', backgroundColor: '#1a1a2e', color: '#fff', borderRadius: 10, padding: 14, fontSize: 16, marginBottom: 12, borderWidth: 1, borderColor: '#2a2a4e' },
  pinError:           { color: '#E24A4A', fontSize: 14, marginBottom: 12 },
  pinBtn:             { width: '100%', backgroundColor: '#4A90E2', borderRadius: 10, padding: 16, alignItems: 'center', marginTop: 4 },
  pinBtnText:         { color: '#fff', fontSize: 16, fontWeight: 'bold' },
  pinInputRow:        { width: '100%', flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  pinEye:             { padding: 10, marginLeft: 8 },
  pinEyeText:         { fontSize: 20 },
  error:              { color: '#E24A4A', textAlign: 'center', margin: 8 },
  buttonRow:          { flexDirection: 'row', alignItems: 'center', marginHorizontal: 20, marginTop: 20 },
  button:             { padding: 20, borderRadius: 50, alignItems: 'center' },
  cancelBtn:          { marginRight: 16, backgroundColor: '#8B3A3A', width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  cancelText:         { color: '#ccc', fontSize: 16, fontWeight: 'bold' },
  vadRow:             { flexDirection: 'row', alignItems: 'center', marginHorizontal: 20, marginTop: 20, gap: 12 },
  vadIndicator:       { padding: 16, borderRadius: 16, alignItems: 'center' },
  buttonText:         { color: '#fff', fontSize: 18, fontWeight: 'bold' },
  textInputRow:       { flexDirection: 'row', alignItems: 'center', marginHorizontal: 20, marginBottom: 8, gap: 8 },
  textInputField:     { flex: 1, backgroundColor: '#2a2a4e', color: '#fff', borderRadius: 16, paddingHorizontal: 16, paddingVertical: 10, fontSize: 15, maxHeight: 120 },
  textSendBtn:        { backgroundColor: '#4A90E2', width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  textSendBtnText:    { color: '#fff', fontSize: 20, fontWeight: 'bold' },
  terminalToggle:     { marginHorizontal: 20, marginBottom: 4, paddingVertical: 6, alignItems: 'center', backgroundColor: '#2a2a4e', borderRadius: 8 },
  terminalToggleText: { color: '#aaa', fontSize: 13 },
  terminalBlock:      { marginHorizontal: 12, marginBottom: 8, backgroundColor: '#0d0d1a', borderRadius: 8 },
  terminalScroll:     { padding: 8 },
  terminalText:       { color: '#4AE27A', fontSize: 11, fontFamily: 'monospace' },
  terminalKeys:       { flexDirection: 'row', gap: 16, paddingHorizontal: 8 },
  terminalKeysFit:    { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 8 },
  keyBtn:             { backgroundColor: '#2a2a4e', paddingHorizontal: 24, paddingVertical: 4, borderRadius: 8 },
  keyText:            { color: '#fff', fontSize: 20 },
  terminalKeyFitBtn:  { backgroundColor: '#2a2a4e', paddingHorizontal: 16, paddingVertical: 4, borderRadius: 8 },
  terminalKeyFitText: { color: '#fff', fontSize: 18 },
  shellPageHeader:    { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#2a2a4e' },
  shellPageTitle:     { color: '#4AE27A', fontSize: 16, fontWeight: 'bold', fontFamily: 'monospace' },
  shellPageClose:     { color: '#8B3A3A', fontSize: 20, paddingHorizontal: 8 },
  shellTerminal:      { flex: 1, backgroundColor: '#0d0d1a' },
});
