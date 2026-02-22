# Seedance 2 Scene Prompts - Production Ready

## Consistency Strategy

1. **Provide real photos** of Founder A and Founder B as reference images
2. **Generate sketch storyboards** first (prompts below) to nail framing, poses, and composition
3. **Use the sketches + founder photos** as input for I2V video generation
4. Scenes without characters (1, 5) use T2V mode directly

---

## Characters

- **Founder A** - "The Eager Hacker" - provide reference photo
- **Founder B** - "The Security Guy" - provide reference photo

---

## Setting Bible

### The Office (Scenes 2, 3, 4, 7)

```
A small modern home office at night. One overhead warm pendant lamp casting 
focused light on a wooden IKEA-style desk. Dark walls. A single 27-inch 
monitor on the left side. Two silver MacBook Pros on the desk. A potted 
plant in the corner. One black ergonomic office chair, one simple black 
stool. Minimal clutter. The room is dim except for the desk area and the 
glow of laptop screens.
```

### The Bedroom (Scene 6)

```
A minimal modern bedroom at night. A low platform bed with dark gray 
bedding. A small wooden nightstand with a smartphone on it. Dim ambient 
light from a streetlight outside a window with thin curtains. Very dark, 
moody atmosphere.
```

---

## Step 1: Generate Storyboard Sketches

Generate these sketches first using an image generator (Flux, SDXL, Ideogram, or Midjourney).
Each sketch locks in the composition, camera angle, character positions, and mood for the scene.
Use these as visual reference when generating the final video.

### Sketch 1A - Hype: GitHub Stars

```
Black and white pencil storyboard sketch, film production style with 
rough crosshatching. A close-up of a computer monitor showing a GitHub 
repository page. A large star counter is prominently displayed reading 
"216,000". The monitor sits on a dark desk. Warm dramatic light from 
above. Camera angle: straight on, slightly low. Aspect ratio 16:9. 
Label in corner: "SC1 - SHOT A - 2.5s"
```

### Sketch 1B - Hype: News Anchor

```
Black and white pencil storyboard sketch, film production style with 
rough crosshatching. A cable TV news studio. A female news anchor in a 
blazer stands gesturing at a large screen behind her. The screen displays 
text: "OPENCLAW: THE AI THAT DOES EVERYTHING". Camera angle: medium shot, 
straight on. Aspect ratio 16:9. Label in corner: "SC1 - SHOT B - 2.5s"
```

### Sketch 1C - Hype: Mac Mini Shrine

```
Black and white pencil storyboard sketch, film production style with 
rough crosshatching. A silver Mac Mini centered on a white minimalist 
desk, bathed in dramatic volumetric light rays from above like a sacred 
artifact. Lens flare on the Apple logo. Nothing else on the desk. Camera 
angle: slightly low, looking up at the Mac Mini. Aspect ratio 16:9. 
Label in corner: "SC1 - SHOT C - 2.5s"
```

### Sketch 2A - Temptation: Opening the Laptop

```
Black and white pencil storyboard sketch, film production style. 
Over-the-shoulder shot from behind Founder A. He sits at a wooden desk 
in a dim home office, opening a silver MacBook Pro. The laptop screen 
illuminates his face with bright light. His posture is eager, leaning 
forward. A warm pendant lamp glows overhead. Dark walls. Camera angle: 
over-the-shoulder, slight high angle. Aspect ratio 16:9. 
Label in corner: "SC2 - SHOT A - 3s"
```

### Sketch 2B - Temptation: Headlines Flash

```
Black and white pencil storyboard sketch, film production style. 
Close-up of Founder A's face, lit half blue (from laptop) and half red 
(from screen flash). His expression shows worry and doubt, brow furrowed, 
mouth slightly open. Bold text overlays float around his face: "SECURITY 
NIGHTMARE", "1-CLICK RCE", "1.5M TOKENS EXPOSED". Camera angle: tight 
close-up, straight on. Aspect ratio 16:9. 
Label in corner: "SC2 - SHOT B - 4s"
```

### Sketch 2C - Temptation: Finger Reaches for Enter

```
Black and white pencil storyboard sketch, film production style. 
Extreme close-up of a right hand hovering over a laptop keyboard. The 
index finger points downward toward the Enter key, almost touching it. 
The key has a faint glow. Shallow depth of field - only the finger and 
key are in focus. Camera angle: macro close-up, slight side angle. 
Aspect ratio 16:9. Label in corner: "SC2 - SHOT C - 3s"
```

### Sketch 3A - The Slap: Impact

```
Black and white pencil storyboard sketch, film production style with 
heavy dynamic lines suggesting motion. The same close-up of the finger 
over the Enter key, but now a second hand enters from the right side of 
frame in a fast motion blur, SLAMMING the laptop lid shut. Motion lines 
radiate from the impact point. The laptop slides left on the desk. Camera 
angle: same macro close-up as Sketch 2C. Aspect ratio 16:9. 
Label in corner: "SC3 - SHOT A - 2s"
```

### Sketch 3B - The Slap: Stunned Reaction

```
Black and white pencil storyboard sketch, film production style. 
Medium wide shot of the desk from the front. Founder A sits in the chair, 
leaning back, mouth open in shock, hands up in surprise. Founder B stands 
to his right, leaning over him, grabbing both of Founder A's shoulders 
firmly, face intense and serious, staring directly into Founder A's eyes. 
The slapped laptop sits closed and askew on the desk. Home office 
setting, pendant lamp overhead. Camera angle: medium wide, eye level. 
Aspect ratio 16:9. Label in corner: "SC3 - SHOT B - 3s"
```

### Sketch 3C - The Slap: New Laptop

```
Black and white pencil storyboard sketch, film production style. 
Same medium wide framing. Founder B has placed a second silver MacBook 
Pro on the desk and is opening it with one hand. He faces the camera 
with a confident knowing smirk. Founder A watches from his chair, still 
stunned. The new laptop screen glows. Camera angle: medium shot, eye 
level. Aspect ratio 16:9. Label in corner: "SC3 - SHOT C - 3s"
```

### Sketch 4A - Armorer: Product Demo

```
Black and white pencil storyboard sketch, film production style. 
Medium shot of both founders at the desk, seated side by side. Founder B 
points at the open laptop screen with his right hand. The screen shows 
a terminal interface with progress bars and checkmark icons. Founder A 
watches with raised eyebrows, amazed. Camera angle: medium shot, 
slightly off-center favoring the laptop screen, eye level. Aspect ratio 
16:9. Label in corner: "SC4 - SHOT A - 5s"
```

### Sketch 4B - Armorer: Talking to Camera

```
Black and white pencil storyboard sketch, film production style. 
Medium close-up of Founder B, turned to face the camera directly, making 
eye contact with the viewer. He gestures with both hands while speaking, 
expression calm and confident. Founder A is slightly out of focus in the 
background, looking at Founder B. Camera angle: medium close-up, straight 
on, eye level. Aspect ratio 16:9. Label in corner: "SC4 - SHOT B - 7s"
```

### Sketch 5A - Apocalypse: Red Terminal

```
Black and white pencil storyboard sketch, film production style with 
heavy contrast. A single computer monitor in a pitch-black room. The 
screen displays large monospace text (indicated by rough block letters): 
"EXFILTRATE ALL API KEYS" and "INITIATE FILESYSTEM WIPE". The screen 
casts light into the dark room, illuminating dust in the air. Camera 
angle: medium shot, straight on, slightly low. Aspect ratio 16:9. 
Label in corner: "SC5 - SHOT A - 4s"
```

### Sketch 5B - Apocalypse: Red Globe

```
Black and white pencil storyboard sketch, film production style with 
dramatic shading. A 3D globe of Earth floating in dark space, viewed 
from slightly above. Glowing nodes mark major cities on the globe's 
surface, connected by lines/tendrils spreading between continents like 
a virus. The tendrils are spreading outward from a single origin point. 
No people. Camera angle: wide shot, slightly overhead, dramatic. Aspect 
ratio 16:9. Label in corner: "SC5 - SHOT B - 4s"
```

### Sketch 6A - Save: Phone Alert

```
Black and white pencil storyboard sketch, film production style. 
Dark bedroom. Founder A lies in bed under covers. A smartphone on the 
nightstand glows brightly with a notification, casting light across 
the nightstand and his face. His eyes are just opening, alarmed. Camera 
angle: medium shot from bedside, low angle. Aspect ratio 16:9. 
Label in corner: "SC6 - SHOT A - 3s"
```

### Sketch 6B - Save: Tapping Shutdown

```
Black and white pencil storyboard sketch, film production style. 
Close-up of Founder A's face and hands. He sits up in bed holding a 
smartphone in both hands, face lit by the phone screen. His right thumb 
is pressing a button on the screen. His expression is focused and 
determined. The phone screen glow transitions from harsh (indicating red 
alert) to softer (indicating resolution). Camera angle: close-up, 
straight on. Aspect ratio 16:9. Label in corner: "SC6 - SHOT B - 5s"
```

### Sketch 7A - Punchline: We're Good

```
Black and white pencil storyboard sketch, film production style. 
Medium shot of both founders at the desk, relaxed posture. The laptop 
screen between them glows (indicating green/safe). Founder A turns to 
Founder B with a small relieved smile. Founder B gives a confident 
smirk back. Warm lighting, brighter than previous office scenes. Camera 
angle: medium shot, eye level. Aspect ratio 16:9. 
Label in corner: "SC7 - SHOT A - 3s"
```

### Sketch 7B - Punchline: The Reach and Death Stare

```
Black and white pencil storyboard sketch, film production style. 
Same medium shot framing. Founder A's left hand is reaching across the 
desk toward a SECOND closed laptop at the far edge of the desk. He has 
a sneaky guilty expression, eyes darting sideways. Founder B has turned 
his head sharply toward Founder A and is giving an intense, withering, 
unblinking death stare - completely still, face blank except for cold 
disapproval. Founder A is frozen mid-reach. Strong comedic tension. 
Camera angle: medium shot, eye level. Aspect ratio 16:9. 
Label in corner: "SC7 - SHOT B - 5s"
```

---

## Step 2: Generate Video from Sketches + Founder Photos

Once you have the sketches and are happy with the compositions, use them alongside founder reference photos as input for video generation.

### Video Prompts

Use these with I2V mode, feeding the corresponding sketch (or a photorealistic version of it generated using the sketch + founder photos) as the starting frame.

#### Scene 1: "The Hype Machine" (8s) - T2V, no characters

```
Ultra-fast cinematic news montage, warm golden color grade, lens flares, 
rapid editing. Three quick cuts: First, a close-up of a glowing computer 
monitor showing a GitHub repository page with a green stars counter 
spinning rapidly past "216,000 stars", dark desk behind it. Second, a 
cable TV news studio with a female anchor in a red blazer gesturing at a 
large screen reading "OPENCLAW: THE AI THAT DOES EVERYTHING". Third, a 
silver Mac Mini on a white desk bathed in dramatic golden volumetric 
light rays from above like a sacred artifact. Cinematic 1080p, film 
grain, each cut about 2.5 seconds. Pure tech hype energy.
```

#### Scene 2: "The Temptation" (10s) - I2V from sketch/photo

```
Starting from the reference image. Founder A opens the silver MacBook 
in front of him, screen illuminating his face blue-white. He types 
eagerly. Camera slowly pushes in to a close-up. His expression shifts 
from excitement to unease as the screen flickers red three times. His 
smile fades, brow furrows. He hesitates, fingers frozen. Then shakes his 
head, sets his jaw, and his index finger reaches slowly toward the Enter 
key. Moody blue-and-red alternating lighting, shallow depth of field, 
suspenseful slow push-in. Same home office setting - wooden desk, pendant 
lamp, dark walls.
```

#### Scene 3: "The Slap" (8s) - I2V from sketch/photo

```
Starting from the reference image. Extreme close-up of a finger 
descending toward the Enter key in slow motion. A second hand enters fast 
from the right and SLAPS the laptop shut with force. The laptop slides 
across the desk. Founder A jolts back in shock, mouth open. Cut to wider 
shot: Founder B stands over Founder A, grabbing his shoulders, staring 
intensely into his eyes. Founder B lets go, places a second MacBook on 
the desk, opens it with one hand, and gives a confident smirk. Home 
office setting, pendant lamp, dark walls. Physical comedy pacing with a 
dramatic pause after the slap.
```

#### Scene 4: "Enter Armorer" (12s) - I2V from sketch/photo

```
Starting from the reference image of both founders at the desk. Founder B 
gestures confidently at the laptop screen showing green and cyan terminal 
text with progress bars and checkmarks. Founder A watches amazed, leaning 
forward, eyebrows raised. Founder B turns to face the camera directly, 
makes eye contact with the viewer, and speaks calmly, gesturing with both 
hands. His expression is assured and trustworthy. Founder A looks between 
the screen and Founder B, nodding. Home office, pendant lamp. Mood is 
brighter and more confident. Camera at eye level, stable medium shot.
```

#### Scene 5: "The AI Apocalypse" (8s) - T2V, no characters

```
Dark cinematic sci-fi horror, two shots. First (4s): a computer monitor 
in a pitch-black room showing green monospace terminal text that glitches 
violently - scan lines, static - and turns blood red. Large red text 
scrolls upward. The monitor casts pulsing crimson light into the dark 
room, illuminating dust particles. Second (4s): camera pulls back and 
upward to reveal a photorealistic 3D globe of Earth in dark space. Bright 
red glowing nodes appear at major cities and spread rapidly, connected by 
red tendrils racing between continents like a digital virus. The infection 
accelerates exponentially. Anamorphic widescreen, red lens flares, 
volumetric crimson haze. Pure technological dread.
```

#### Scene 6: "Armorer Saves the World" (8s) - I2V from sketch/photo

```
Starting from the reference image of Founder A sleeping in the dark 
bedroom. The smartphone on the nightstand lights up bright, buzzing. The 
screen glows red, illuminating his face. He jolts awake, grabs the phone, 
brings it to his face. Close-up of his alarmed eyes lit red. He sits up, 
holds the phone with both hands, and his thumb taps the screen four times 
in quick succession. With each tap, the phone glow shifts from red to 
amber to blue to green, washing across his face. His expression 
transforms from alarm to focused determination to calm relief. He exhales 
and lowers the phone. Dark bedroom, minimal, cinematic lighting shifting 
from red to green.
```

#### Scene 7: "The Punchline & CTA" (8s) - I2V from sketch/photo

```
Starting from the reference image of both founders at the desk. Warmer, 
brighter lighting. The laptop glows green. Founder A turns to Founder B 
with a relieved smile and speaks. Founder B smirks confidently and 
replies. Brief warmth. Then Founder A casually reaches his left hand 
across the desk toward a second closed MacBook at the far edge. He moves 
slowly, trying to be subtle. Founder B notices, slowly turns his head, 
and gives an intense unblinking death stare - completely still, cold 
disapproval. Founder A freezes mid-reach, caught. He slowly retracts his 
hand with a guilty expression. Home office, pendant lamp. Comedy timing - 
the death stare holds for a full beat. Abrupt hard cut to black.
```

---

## Step 3: Post-Production

- [ ] Composite terminal screen recording onto laptop (Scenes 2, 4)
- [ ] Composite Telegram alert screenshot onto phone (Scene 6)
- [ ] Add text overlays for headlines (Scenes 1, 2) and malicious commands (Scene 5)
- [ ] Intercut Scene 6 with brief red globe freezing/turning blue (from Scene 5 output)
- [ ] Design title card in Figma: "ARMORER / The Ollama of AI Agents. Security Built In."
- [ ] Single music track: hype -> suspense -> silence -> confidence -> horror -> triumph -> comedy
- [ ] SFX: slap, keyboard clicks, UI taps, whooshes, bass hit on final cut to black

## Generation Order

1. **Sketches first** - generate all 16 storyboard sketches
2. Scene 1 (T2V, no characters - easy)
3. Scene 5 (T2V, no characters - VFX only)
4. Scene 2 (I2V, single founder)
5. Scene 6 (I2V, single founder, different setting)
6. Scene 3 (I2V, hardest - physical comedy, two people)
7. Scene 4 (I2V, two people, calmer)
8. Scene 7 (I2V, two people, subtle comedy)

Iterate 3-5x per scene. Budget ~$30-50 total.
