# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

The marketing site (`site/`) is web. The product itself is an Electron desktop app (Linux, macOS, Windows) plus a native iOS/iPadOS app; their own surfaces follow their platforms.

## Users

Developers who run several AI coding agents ("harnesses") at once (Codex, Claude Code, Antigravity, Muse, Pi, OpenCode, Grok Build), often across more than one machine, and who want to keep steering that work from one place, including from their phone when away from the desk. The first user is the author (lxe), who uses it daily across Linux, macOS and iOS.

## Product Purpose

Superharness is one workspace for every coding agent you already run. It reads each harness's existing sessions and lets you read, reply to, steer and start them from the desktop app or the iOS app, with push notifications when an agent finishes or needs input. Success: a developer stops switching between agent apps and can keep work moving from anywhere.

## Positioning

It takes over the sessions you already have. Superharness does not start its own agent or ask you to move work into it: it attaches to each harness's own sessions (desktop apps, CLIs, tmux, remote SSH hosts) without changing them. Each harness keeps its own transcripts, sign-in and sandboxes.

## Operating Context

- Desktop app runs on the developer's own machine; the phone pairs to it over the local network or Tailscale (QR code, nearby list or address).
- The iOS app can connect to more than one machine and switch between them.
- Voice dictation runs locally through whisperd (github.com/lxe/whisperd), a native Whisper server built for Superharness: about 50–80 ms end to end on an RTX 5090 (per the whisperd benchmarks); CUDA, Vulkan, Metal or CPU.
- No accounts, analytics or tracking. One push relay forwards notifications to Apple; the privacy page describes what it sees.

## Capabilities and Constraints

- Supported harnesses: OpenAI Codex (including Codex threads on other machines), Claude (Desktop, Claude Code, tmux, remote SSH), Google Antigravity, Meta Muse, Pi, OpenCode, Grok Build.
- Features: unified transcripts, split view, live tmux view, Master Orchestrator, native fork for six harnesses, message queueing, quota gauges, one-line summaries, shared pin/folder/section organization synced to iOS, remote machines (SSH hosts and Codex remote machines), desktop and phone notifications, push-to-talk dictation, `superharness` command line and MCP server, attachments (photos, videos, files), demo mode, iPad layout, several paired computers per phone.
- iOS app is live on the App Store: https://apps.apple.com/app/id6839728222 (released 2026-11-29).
- Desktop downloads: GitHub releases at https://github.com/lxe/superharness/releases/latest. Open source, MIT.
- Alpha software: expect rough edges and breaking changes.

## Brand Commitments

- Name: "Superharness", one word.
- Hero copy written by lxe: "All your coding agents in one superapp." and the two taglines in `site/src/index.html`.
- Logo: `site/src/img/logo.svg`; app icon `site/src/img/icon-512.png`.
- The site looks like the app: dark obsidian canvas, porcelain ink, raised surfaces (confirmed 2026-11-29: refine this look, don't replace it).

## Evidence on Hand

- Real screenshots: `site/src/img/` (desktop, iOS list, chat, working, question, new chat, usage, pairing, master, iPad).
- whisperd benchmark claim as above, linked to its README.
- No testimonials, customer logos, user counts or press. Do not invent any.

## Product Principles

- Your agents, your sessions: never imply Superharness replaces or re-hosts a harness.
- Local and private by default; say exactly what leaves the machine.
- Mobile is a full client, not a viewer.
- Honest about maturity: alpha, one person's workflow first.
