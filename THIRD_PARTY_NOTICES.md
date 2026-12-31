# Third-party notices

dirness is licensed under MIT; see `LICENSE`.

The design was written after reading the projects below. `docs/PRIOR-ART.md`
records the files and line pointers that were consulted. No source code from
these projects is copied into dirness unless listed here with its license.

## Pi — MIT

- Repository: <https://github.com/earendil-works/pi>
- Commit read: `6549fef836a13f6e9e8a073761c809616e5dd19a`
- Copyright (c) 2026 Earendil Inc.
- Used for: agent-loop shape, tool-call pipeline, compaction model,
  extension API shape, and prompt guidance.

```text
MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Hermes Agent — MIT

- Repository: <https://github.com/NousResearch/hermes-agent>
- Commit read: `3158e0779add50282a6fa69e16e4eb2a26a9a623`
- Copyright (c) 2025 Nous Research
- Used for: skill store and review design, Hermes's review and `/learn`
  prompt language (adapted to dirness's smaller tool set), memory approach,
  and prompt guidance.

```text
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Nouride — FSL-1.1-ALv2 (reference only)

- Nouride is not MIT licensed. It is used only as a reference for its
  published arm64 measurements and design ideas already summarized in
  `docs/PRIOR-ART.md` (one-timer cron, compact tool profile, spill-to-file
  sizing). No Nouride source code or source text is used in dirness.
