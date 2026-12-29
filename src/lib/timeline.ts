// движок считает время по файлу, а у копии-варианта (слоу/спид ап) своя длина:
// интерфейс живет в секундах оригинала, autoSpeed переводит туда и обратно

export function srcToUi(seconds: number, ratio: number): number {
  if (!(ratio > 0) || ratio === 1) return seconds;
  return seconds / ratio;
}

export function uiToSrc(seconds: number, ratio: number): number {
  if (!(ratio > 0) || ratio === 1) return seconds;
  return seconds * ratio;
}
