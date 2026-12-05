# Video Downloader (Chrome Extension)

A Manifest V3 Chrome extension that finds the videos on the current page and
lets you download them. You can pick the format and resolution and change the
file name before downloading. Everything runs inside your browser, and no
external server is involved.

## Features

- **Automatic detection**: watches network requests to find direct video files
  (MP4, WebM, MOV, MKV, M4V, OGV) and HLS (`.m3u8`) streams. The toolbar badge
  shows how many videos it found.
- **Quality selection**: lists every resolution available in an HLS master playlist.
- **Custom file names**: change the file name before you download.
- **HLS to MP4**: downloads the stream segments in parallel and retries any that
  fail. It decrypts AES-128 streams, converts MPEG-TS to MP4 with mux.js
  (no re-encoding) and turns fragmented MP4 into a standard MP4, so players show
  the correct duration and seeking works.
- **Live streams**: saves the part of the stream that has played so far.
- **Warnings**: tells you when a stream is DRM-protected (these can't be
  downloaded) or when the audio is in a separate track.
- **Download history**: shows progress for each download. You can cancel a
  download, show the file in its folder, open the source page or remove an
  entry. Up to 200 downloads are kept.

## Installation

1. Clone or download this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the project folder.

## Usage

Start playing the video on the page, then open the extension popup. If the video
isn't listed, click **Refresh**.

> The extension's interface is currently in Turkish.

## Credits

- [mux.js](https://github.com/videojs/mux.js) (Apache-2.0), used to convert MPEG-TS to MP4.

## Disclaimer

Only download content you have the right to download. This extension does not
bypass DRM.
# chrome-video-downloader
