# Marketing Video - Production Guide

## Files

| File | Description |
|------|-------------|
| `video_script.md` | Full script with scene directions, audio notes, and Seedance prompts |
| `scene_prompts.md` | Copy-paste-ready Seedance 2 prompts + multi-shot alternatives |
| `voiceover_script.md` | Time-coded dialogue and voiceover lines (~62s total) |
| `openclaw_security_research.md` | All sourced security data points, quotes, and Armorer capabilities |

## Production Steps

### 1. Shoot Reference Photos
Take a few photos of both cofounders (consistent lighting, same outfits you want in the video). Use these as input for Seedance's **image-to-video** mode to keep characters consistent across all 7 scenes.

### 2. Generate Scenes in Seedance 2
Start with the two **multi-shot combined prompts** in `scene_prompts.md` (Scenes 2+3 and 5+6) - they give better continuity. Generate the remaining scenes individually. Expect to iterate a few times per scene to get the right feel.

### 3. Screen Record the Real UI
Composite actual footage onto the laptop/phone screens in post:
- **Scene 4**: Run `armorer install openclaw` and screen record the terminal output
- **Scene 6**: Screenshot a real Telegram alert from Armorer's guard (or mock one up)

### 4. Post-Production (CapCut or DaVinci Resolve)
- Stitch the 7 clips in order
- Composite screen recordings onto laptop/phone screens
- Design the title card in Figma ("ARMORER" + tagline + GitHub URL)
- Add a single music track following the arc: hype → suspense → silence → confidence → horror → triumph → comedy
- Add SFX: the slap, UI clicks, whooshes, final bass hit on smash cut

### 5. Get Feedback
Show a rough cut to 2-3 people outside the team before polishing. Comedy timing on Scene 3 (the slap) and Scene 7 (the death stare) will make or break it.

### 6. Submit
YC applications take a 1-minute video. This script fits at ~62 seconds.

## Scene Breakdown

| # | Scene | Duration | Tone |
|---|-------|----------|------|
| 1 | The Hype Machine | 8s | News montage, golden euphoria |
| 2 | The Temptation | 10s | Suspense, security headlines |
| 3 | The Slap | 8s | Physical comedy, the punchline |
| 4 | Enter Armorer | 12s | Confident product demo |
| 5 | The AI Apocalypse | 8s | Dark sci-fi horror |
| 6 | Armorer Saves the World | 8s | Action hero rescue |
| 7 | The Punchline & CTA | 8s | Comedy payoff + title card |
| | **Total** | **~62s** | |
