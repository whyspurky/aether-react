// кроссфейд уже показал входящий трек своим слоем: классический свап
// useDisplayTrack на 200 мс после коммита не нужен и выглядит как второй переход
let instantTrackId: number | null = null;
let timer: number | null = null;

export function requestInstantTrackSwap(trackId: number) {
  instantTrackId = trackId;
  if (timer !== null) window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    instantTrackId = null;
    timer = null;
  }, 1000);
}

export function isInstantTrackSwap(trackId: number) {
  return instantTrackId === trackId;
}
