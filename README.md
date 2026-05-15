# X Download Archive

> One-click archive of any tweet on X / Twitter — bundles tweet text, structured `metadata.json`, and the original media into a single ZIP.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open [`x-download-archive.user.js`](./x-download-archive.user.js) → click **Raw** → confirm install.
3. Visit any tweet on `x.com` / `twitter.com`. Hover over the tweet — a small archive button appears next to the avatar. Click it to add the tweet to the queue, then click **Start** in the queue panel.

## Queue

Use the floating queue panel in the bottom-left corner:

1. Click archive buttons on multiple tweets to add them to the queue. Duplicate tweet IDs are skipped.
2. Click **Start** to download serially. You can keep adding tweets while the queue is running.

The ZIP is grouped by author:

```
x_archive_{timestamp}.zip
├── @screen_name/
│   └── {screen_name}_{YYYYMMDD}_{HHmmss}_{tweetId}_{summary}/
│       ├── metadata.json
│       ├── {tweetId}_1.{ext}
│       └── ...
└── @another_user/
    └── ...
```

## What you get

```
{screen_name}_{YYYYMMDD}_{HHmmss}_{tweetId}_{summary}.zip
└── …same basename…/
    ├── metadata.json      # tweet text, author, stats, entities, media URLs, archive time
    ├── {tweetId}_1.{ext}
    ├── {tweetId}_2.{ext}
    └── …
```

`metadata.json` includes:

- Tweet text (long-form `note_tweet` aware) + language + creation time (UTC + raw)
- Author profile (screen name, display name, avatar URL, follower / following counts, verified)
- Engagement stats (retweet / favorite / reply / quote / bookmark / view counts)
- Entities (hashtags, mentions, expanded URLs)
- Media descriptors (type, original URL, preview URL, width / height, video duration / bitrate)
- Reply / quote relations + (optional) quoted tweet summary
- Archive timestamp + script version

## Settings

The userscript uses `@grant none` (required for JSZip — see design doc), so the userscript-manager menu entry is unavailable. Open the settings panel from DevTools console:

```js
__xda.showSettings();
```

## Compatibility

| Browser | Status |
|---|---|
| Chrome / Edge / Brave + Tampermonkey | ✅ tested |
| Firefox + Violentmonkey | ✅ Strict Tracking Protection workaround built in |
| Tampermonkey, Violentmonkey, Greasemonkey 4 | ✅ |

## Credits

Built on patterns and proven-good details from [twitter-click-and-save](https://github.com/AlttiRi/twitter-click-and-save) by **AlttiRi** — many thanks. Specifically reused with credit:

- `TweetResultByRestId` GraphQL parameters and the guest Bearer token
- Photo URL fallback chain (`orig` → `4096x4096` → `large` → `medium` → `small`)
- Firefox Strict-Tracking-Protection fetch wrapper
- Stable Twitter DOM contracts

## License

[GPL-3.0](./LICENSE)
