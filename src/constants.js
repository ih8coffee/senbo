const IMAGE_EXT = /\.(png|jpe?g|gif|webp)(\?.*)?$/i;
const URL_REGEX = /https?:\/\/[^\s<>]+/gi;

module.exports = { IMAGE_EXT, URL_REGEX };
