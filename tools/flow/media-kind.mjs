export function isVideoAsset(asset = {}) {
  return asset.tag === 'VIDEO' || asset.tag === 'VIDEO_TILE';
}

export function matchesRequestedMediaType(asset, mediaType = 'IMAGE') {
  return mediaType === 'VIDEO' ? isVideoAsset(asset) : !isVideoAsset(asset);
}
