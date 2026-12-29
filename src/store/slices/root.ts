import type { StoreApi } from 'zustand';
import type { ProxySlice } from './proxy';
import type { UiSlice } from './ui';
import type { CacheSlice } from './cache';
import type { LibrarySlice } from './library';
import type { PlayerSlice } from './player';
import type { GlobalBindsSlice } from './globalBinds';
import type { StatsSlice } from './stats';
import type { OfflineSlice } from './offline';
import type { AudioSlice } from './audio';
import type { AuthSlice } from './auth';
import type { LikesSlice } from './likes';
import type { ProfileSlice } from './profile';
import type { RecsSlice } from './recs';
import type { AppearanceSlice } from './appearance';
import type { ScrobbleSlice } from './scrobble';

export type RootState = ProxySlice &
  UiSlice &
  CacheSlice &
  LibrarySlice &
  PlayerSlice &
  GlobalBindsSlice &
  StatsSlice &
  OfflineSlice &
  AudioSlice &
  AuthSlice &
  LikesSlice &
  ProfileSlice &
  RecsSlice &
  AppearanceSlice &
  ScrobbleSlice;

export type SliceSet = StoreApi<RootState>['setState'];
export type SliceGet = StoreApi<RootState>['getState'];

// типизированный set/get вместо any: иначе переименование поля не ловит tsc
export type SliceCreator<T> = (set: SliceSet, get: SliceGet) => T;
