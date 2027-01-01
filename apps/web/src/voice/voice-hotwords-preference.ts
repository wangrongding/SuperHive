import { useSyncExternalStore } from "react";
import { storedVoiceHotwordsKey } from "../app-storage";
import { VOICE_HOTWORDS_RAW_MAX } from "./voice-hotwords";

/**
 * 「语音输入热词」：按浏览器保存在 localStorage，不发往服务端。
 * 设置里改了，下次开麦直接生效；别的标签页改了也同步（storage 事件）。
 */

const listeners = new Set<() => void>();
let fallbackRaw: string | undefined;

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key === null || event.key === storedVoiceHotwordsKey) {
    fallbackRaw = undefined;
    notify();
  }
}

export function storedVoiceHotwordsRaw(): string {
  if (typeof localStorage === "undefined")
    return (fallbackRaw ?? "").slice(0, VOICE_HOTWORDS_RAW_MAX);
  try {
    return (localStorage.getItem(storedVoiceHotwordsKey) ?? fallbackRaw ?? "").slice(
      0,
      VOICE_HOTWORDS_RAW_MAX,
    );
  } catch {
    return (fallbackRaw ?? "").slice(0, VOICE_HOTWORDS_RAW_MAX);
  }
}

export function setVoiceHotwordsRaw(raw: string): void {
  const next = raw.slice(0, VOICE_HOTWORDS_RAW_MAX);
  fallbackRaw = undefined;
  if (typeof localStorage !== "undefined") {
    try {
      if (next === "") localStorage.removeItem(storedVoiceHotwordsKey);
      else localStorage.setItem(storedVoiceHotwordsKey, next);
    } catch {
      fallbackRaw = next;
    }
  } else {
    fallbackRaw = next;
  }
  notify();
}

function subscribe(listener: () => void) {
  if (typeof window === "undefined") return () => undefined;
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export function useVoiceHotwordsRaw(): string {
  return useSyncExternalStore(subscribe, storedVoiceHotwordsRaw, () => "");
}
