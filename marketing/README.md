# Marketing Video - Production Guide

## Files

| File | Description |
|------|-------------|
| `video_script.md` | Master script with scene directions, audio notes, and feature callouts |
| `scene_prompts.md` | **Start here.** Character bible, setting bible, reference frame prompts, and production-ready Seedance/Kling prompts |
| `voiceover_script.md` | Time-coded dialogue and voiceover lines (~62s total) |
| `openclaw_security_research.md` | All sourced security data points, quotes, and Armorer capabilities |

## Production Steps

### 1. Shoot Reference Photos
Take photos of both cofounders in the exact outfits defined in the **Character Bible** (`scene_prompts.md`). Consistent lighting, same clothes, multiple angles (front, 3/4, profile). These photos are the foundation for cross-scene consistency.

### 2. Generate Reference Frames
Use an image generator (Flux, SDXL, or Ideogram) to create three "hero frames" from the **Reference Frame Prompts** in `scene_prompts.md`:
- **Frame A** - Both cofounders at the desk (used for Scenes 3, 4, 7)
- **Frame B** - Cofounder A alone at desk (used for Scene 2)
- **Frame C** - Cofounder A in bed (used for Scene 6)

Iterate until the faces and setting match your real appearance. These frames become your I2V starting images.

### 3. Generate Video Scenes
Use **Kling v2.6** (best for physical comedy and cinematic humans) or **Seedance 1 Pro** (best for multi-shot). Generate in this order (easy to hard):

| Order | Scene | Mode | Reference Frame | Difficulty |
|-------|-------|------|-----------------|------------|
| 1 | Scene 1 (Hype) | T2V | None | Easy |
| 2 | Scene 5 (Apocalypse) | T2V | None | Easy |
| 3 | Scene 2 (Temptation) | I2V | Frame B | Medium |
| 4 | Scene 6 (Save) | I2V | Frame C | Medium |
| 5 | Scene 3 (Slap) | I2V | Frame B | Hard |
| 6 | Scene 4 (Armorer) | I2V | Frame A | Medium |
| 7 | Scene 7 (Punchline) | I2V | Frame A | Medium |

Expect 3-5 iterations per scene. Budget ~$30-50 total on Kling/Seedance via Replicate.

### 4. Post-Production (CapCut or DaVinci Resolve)
- Stitch the 7 clips in order
- **Composite screen recordings** onto laptop screens (Scene 4: Armorer CLI, Scene 2: terminal)
- **Composite Telegram alert** onto phone screen (Scene 6)
- **Add text overlays** for headlines (Scene 1, Scene 2) and malicious commands (Scene 5)
- Design **title card** in Figma ("ARMORER" + tagline + GitHub URL)
- Add single music track following the arc: hype -> suspense -> silence -> confidence -> horror -> triumph -> comedy
- Add SFX: the slap, UI clicks, whooshes, final bass hit

### 5. Get Feedback
Show a rough cut to 2-3 people outside the team. Comedy timing on Scene 3 (the slap) and Scene 7 (the death stare) will make or break it.

### 6. Submit
YC applications take a 1-minute video. This script fits at ~62 seconds.

## Scene Breakdown

| # | Scene | Duration | Tone |
|---|-------|----------|------|
| 1 | The Hype Machine | 8s | News montage, golden euphoria |
| 2 | The Temptation | 10s | Suspense, security headlines |
| 3 | The Slap | 8s | Physical comedy climax |
| 4 | Enter Armorer | 12s | Confident product demo |
| 5 | The AI Apocalypse | 8s | Dark sci-fi horror |
| 6 | Armorer Saves the World | 8s | Action hero rescue |
| 7 | The Punchline & CTA | 8s | Comedy payoff + title card |
| | **Total** | **~62s** | |

## Consistency Strategy

The #1 problem with AI video is characters looking different in every scene. The solution:

1. **Character Bible** - exact same physical description copy-pasted into every prompt
2. **Setting Bible** - exact same room description for all office scenes
3. **Reference Frames** - generate still hero frames first, then animate with I2V
4. **I2V mode** for every scene with characters (Scenes 2-4, 6-7)
5. **T2V mode** only for non-character scenes (Scenes 1, 5)

All bibles, reference frame prompts, and scene prompts are in `scene_prompts.md`.
