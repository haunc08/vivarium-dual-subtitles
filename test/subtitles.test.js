const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../src/shared/subtitles.js');

test('parses WebVTT with ids, settings, tags, notes and styles', () => {
  const vtt = `﻿WEBVTT - title

STYLE
::cue { color: red }

NOTE a comment
spanning lines

intro
00:00:01.000 --> 00:00:02.500 align:center line:90%
<v Bob><i>Hello</i> &amp; welcome</v>

00:03.000 --> 00:04.000
Line one
<c.yellow>Line two</c>

1:00:00.000 --> 1:00:01.000
<00:00:00.500>karaoke`;
  const cues = V.parseVtt(vtt);
  assert.equal(cues.length, 3);
  assert.deepEqual(cues[0], { start: 1, end: 2.5, text: 'Hello & welcome' });
  assert.equal(cues[1].start, 3);
  assert.equal(cues[1].text, 'Line one\nLine two');
  assert.equal(cues[2].start, 3600);
  assert.equal(cues[2].text, 'karaoke');
});

test('parses SRT incl. CRLF, comma/dot millis, font tags and {\\an8}', () => {
  const srt = '1\r\n00:00:01,000 --> 00:00:02,000\r\n<font color="#fff">Hi</font>\r\n\r\n2\r\n00:00:03.5 --> 00:00:04,250\r\n{\\an8}Top line\r\nsecond\r\n\r\n\r\n3\r\n00:00:05,000 --> 00:00:05,000\r\nzero length\r\n';
  const cues = V.parseSrt(srt);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], { start: 1, end: 2, text: 'Hi' });
  assert.equal(cues[1].start, 3.5);
  assert.equal(cues[1].end, 4.25);
  assert.equal(cues[1].text, 'Top line\nsecond');
});

test('parses ASS dialogue with overrides, commas in text and drawing lines', () => {
  const ass = `[Script Info]
Title: test

[V4+ Styles]
Format: Name, Fontname
Style: Default,Arial

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,{\\i1}Hello,{\\i0} world\\Nnext
Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100
Dialogue: 1,0:00:01.00,0:00:02.50,Default,,0,0,0,,Hello, world\\Nnext`;
  const cues = V.parseAss(ass);
  assert.equal(cues.length, 1);
  assert.deepEqual(cues[0], { start: 1, end: 2.5, text: 'Hello, world\nnext' });
});

test('parses TTML with clock, offset and tick times', () => {
  const ttml = `<?xml version="1.0"?><tt xmlns="http://www.w3.org/ns/ttml" ttp:tickRate="10000000"><body><div>
  <p begin="00:00:01.000" end="00:00:02.000">One<br/>Two</p>
  <p begin="3s" dur="1s"><span>Three</span></p>
  <p begin="50000000t" end="60000000t">Five</p></div></body></tt>`;
  const cues = V.parseTtml(ttml);
  assert.equal(cues.length, 3);
  assert.deepEqual(cues[0], { start: 1, end: 2, text: 'One\nTwo' });
  assert.deepEqual(cues[1], { start: 3, end: 4, text: 'Three' });
  assert.deepEqual(cues[2], { start: 5, end: 6, text: 'Five' });
});

test('detectFormat', () => {
  assert.equal(V.detectFormat('WEBVTT\n\n00:01.000 --> 00:02.000\nx'), 'vtt');
  assert.equal(V.detectFormat('1\n00:00:01,000 --> 00:00:02,000\nx'), 'srt');
  assert.equal(V.detectFormat('[Script Info]\nTitle: x'), 'ass');
  assert.equal(V.detectFormat('#EXTM3U\n#EXT-X-VERSION:3'), 'm3u8');
  assert.equal(V.detectFormat('<tt xmlns="x"><body><p begin="1s" end="2s">a</p></body></tt>'), 'ttml');
  assert.equal(V.detectFormat('{"a":1}'), null);
  assert.equal(V.detectFormat('<html><body>hi</body></html>'), null);
});

test('HLS renditions, segments and timestamp-map joining', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",URI="audio.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Tiếng Việt",LANGUAGE="vi",URI="subs/vi/index.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",AUTOSELECT=YES,URI="https://cdn.example/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1,SUBTITLES="subs"
video.m3u8`;
  const r = V.parseHlsSubtitleRenditions(master, 'https://host.example/movie/master.m3u8');
  assert.deepEqual(r, [
    { name: 'Tiếng Việt', lang: 'vi', url: 'https://host.example/movie/subs/vi/index.m3u8' },
    { name: 'English', lang: 'en', url: 'https://cdn.example/en.m3u8' },
  ]);
  const media = '#EXTM3U\n#EXTINF:10,\nseg0.vtt\n#EXTINF:10,\nseg1.vtt?x=1\n#EXT-X-ENDLIST';
  assert.deepEqual(V.parseHlsSegments(media, 'https://h/a/index.m3u8'), ['https://h/a/seg0.vtt', 'https://h/a/seg1.vtt?x=1']);
  const s0 = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:02.000\nA\n\n00:00:09.000 --> 00:00:10.000\nsplit';
  const s1 = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:10.000 --> 00:00:11.000\nsplit\n\n00:00:12.000 --> 00:00:13.000\nB';
  const joined = V.joinVttSegments([s0, s1]);
  assert.deepEqual(joined.map((c) => [c.start, c.end, c.text]), [[1, 2, 'A'], [9, 11, 'split'], [12, 13, 'B']]);
  assert.equal(V.vttTimestampMapOffset(s0), 10);
});

test('findSubtitleEntries discovers subtitle lists in JSON and ignores images', () => {
  const json = {
    title: 'Movie',
    poster: { url: 'https://img/p.jpg', name: 'poster' },
    sources: [{ file: 'https://cdn/x/master.m3u8', label: 'auto' }],
    subtitles: [
      { url: 'https://subs/en.vtt', lang: 'en', label: 'English' },
      { file: '/api/sub/123', language: 'Vietnamese' },
    ],
    other: [{ id: 1, url: 'https://sub.wyzie.io/c/abc/id/1?format=srt', display: 'Spanish', language: 'es', format: 'srt' }],
  };
  const e = V.findSubtitleEntries(json, 'https://site.example/watch');
  assert.deepEqual(
    e.map((x) => [x.url, x.lang, x.label]),
    [
      ['https://subs/en.vtt', 'en', 'English'],
      ['https://site.example/api/sub/123', 'Vietnamese', 'Vietnamese'],
      ['https://sub.wyzie.io/c/abc/id/1?format=srt', 'es', 'Spanish'],
    ]
  );
});

test('normalizeLang / sameLang', () => {
  assert.equal(V.normalizeLang('English'), 'en');
  assert.equal(V.normalizeLang('eng'), 'en');
  assert.equal(V.normalizeLang('en_US'), 'en-US');
  assert.equal(V.normalizeLang('pt-br'), 'pt-BR');
  assert.equal(V.normalizeLang('Vietnamese [CC]'), 'vi');
  assert.equal(V.normalizeLang('English - SDH'), 'en');
  assert.equal(V.normalizeLang('zh-hant'), 'zh-Hant');
  assert.equal(V.normalizeLang(''), '');
  assert.ok(V.sameLang('vi', 'Vietnamese'));
  assert.ok(V.sameLang('pt-BR', 'por'));
  assert.ok(!V.sameLang('en', 'vi'));
  assert.ok(!V.sameLang('', 'vi'));
});

test('cuesAt handles overlap and gaps; indexAfter', () => {
  const cues = [
    { start: 0, end: 2, text: 'a' },
    { start: 1, end: 5, text: 'b' },
    { start: 3, end: 4, text: 'c' },
    { start: 10, end: 11, text: 'd' },
  ];
  assert.deepEqual(V.cuesAt(cues, 1.5).map((c) => c.text), ['a', 'b']);
  assert.deepEqual(V.cuesAt(cues, 3.5).map((c) => c.text), ['b', 'c']);
  assert.deepEqual(V.cuesAt(cues, 7), []);
  assert.deepEqual(V.cuesAt(cues, -1), []);
  assert.equal(V.indexAfter(cues, 2), 2);
  assert.equal(V.indexAfter(cues, 100), 4);
});

test('contextFromUrl extracts tmdb/imdb/season/episode', () => {
  assert.deepEqual(V.contextFromUrl('https://vivarium.st/watch/tv/1399/2/5'), { type: 'tv', tmdb: '1399', season: '2', episode: '5' });
  assert.deepEqual(V.contextFromUrl('https://vivarium.st/movie/550'), { type: 'movie', tmdb: '550' });
  assert.deepEqual(V.contextFromUrl('https://vivarium.st/s/the-big-bang-theory-1418?w=1&s=1&e=2'), {
    type: 'tv', tmdb: '1418', title: 'the big bang theory', season: '1', episode: '2',
  });
  assert.deepEqual(V.contextFromUrl('https://vivarium.st/m/blade-runner-2049-335984'), { type: 'movie', tmdb: '335984', title: 'blade runner 2049' });
  assert.deepEqual(V.contextFromUrl('https://vidsrc.example/embed/tv/1399/1/2'), { type: 'tv', tmdb: '1399', season: '1', episode: '2' });
  assert.deepEqual(V.contextFromUrl('https://sub.wyzie.io/search?id=tt0944947&season=1&episode=3'), { imdb: 'tt0944947', season: '1', episode: '3' });
  assert.deepEqual(V.contextFromUrl('https://api.themoviedb.org/3/tv/1399/season/1/episode/4?api_key=x'), { type: 'tv', tmdb: '1399', season: '1', episode: '4' });
  assert.deepEqual(V.contextFromUrl('https://x.example/play?tmdb=603&s=1&e=2'), { tmdb: '603', season: '1', episode: '2' });
});

test('toSrt round-trips and subtitleFileName is filesystem-safe', () => {
  const cues = [
    { start: 1.5, end: 3.25, text: 'Hello\nworld' },
    { start: 3661.001, end: 3662, text: 'Hour mark' },
  ];
  const srt = V.toSrt(cues);
  assert.equal(srt, '1\n00:00:01,500 --> 00:00:03,250\nHello\nworld\n\n2\n01:01:01,001 --> 01:01:02,000\nHour mark\n');
  assert.deepEqual(V.parseSrt(srt), cues.map((c) => ({ ...c, start: Math.round(c.start * 1000) / 1000 })));
  assert.equal(V.subtitleFileName('Vietnamese · The.Office.S01E02: "Diversity"', 'vi'), 'Vietnamese - The.Office.S01E02 Diversity.vi.srt');
  assert.equal(V.subtitleFileName('movie.vi.srt', 'vi'), 'movie.vi.srt');
  assert.equal(V.subtitleFileName('', ''), 'subtitles.srt');
});

test('parseSubtitle returns null for non-subtitles', () => {
  assert.equal(V.parseSubtitle('hello world'), null);
  assert.equal(V.parseSubtitle(''), null);
  assert.equal(V.parseSubtitle('WEBVTT\n\n00:01.000 --> 00:02.000\nok').length, 1);
});
