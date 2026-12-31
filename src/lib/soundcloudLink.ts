// публичная ссылка soundcloud: путь и тип ресурса окончательно проверяет rust resolve
const SOUNDCLOUD_LINK_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*soundcloud\.com\/\S+$/i;

export const isSoundcloudLink = (text: string): boolean =>
  SOUNDCLOUD_LINK_RE.test(text.trim());
