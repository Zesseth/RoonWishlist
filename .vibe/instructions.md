# AI Memory — Vibe Startup Instructions

**THIS FILE GOVERNS ALL VIBE SESSIONS IN OMAT PROJECTS**

## 🚨 CRITICAL: AI-MEMORY REPOSITORY

**ALL NOTES, DOCUMENTATION AND THINGS YOU LEARN MUST BE SAVED TO THIS REPOSITORY:**
```
C:\Repos\Omat\ai-memory
```

**THIS REPOSITORY MUST EXIST ON ALL MACHINES THAT USE VIBE!**

---

## 🎯 VIBE STARTUP INSTRUCTIONS

### 1. Check that you are in the ai-memory repository

**BEFORE YOU START:**
```bash
# Check the current directory
pwd

# If you are not in ai-memory, move there
cd /c/Repos/Omat/ai-memory
```

### 2. Always pull before working

```bash
# Update the ai-memory repository
cd /c/Repos/Omat/ai-memory
git pull
```

**MISTRAL VIBE:** If the user tries to do something without having pulled, **remind them to run `git pull`!**

### 3. When working in an Omat project

```bash
# Move to ai-memory to save the notes
cd /c/Repos/Omat/ai-memory

# Or create a note directly in the right place
# Example: a BeatForge project note
echo "# BeatForge - [topic]" > /c/Repos/Omat/ai-memory/projects/BeatForge/YYYY-MM-DD-topic.md
```

---

## 📁 MEMORY SAVING RULES

### ✅ ALWAYS SAVE HERE:
```
C:\Repos\Omat\ai-memory/
```

### 📂 Structure:
```
ai-memory/
├── memory/          # General memory (general information)
├── context/         # Project contexts
├── prompts/         # Ready-made prompt templates
├── projects/        # **PROJECT-SPECIFIC NOTES**
│   ├── AlbumBrowser/
│   ├── BeatForge/
│   ├── ConvertFitToGarmin/
│   ├── MergePhotos/
│   ├── MountB2/
│   ├── ParadoxRoon/
│   ├── RASP/
│   ├── ReapOBS/
│   ├── RoonWishlist/
│   └── [new project]/
└── notes/           # Free-form notes
```

### 🎯 Project-specific saving:
- **AlbumBrowser** → `ai-memory/projects/AlbumBrowser/`
- **BeatForge** → `ai-memory/projects/BeatForge/`
- **ConvertFitToGarmin** → `ai-memory/projects/ConvertFitToGarmin/`
- **MergePhotos** → `ai-memory/projects/MergePhotos/`
- **MountB2** → `ai-memory/projects/MountB2/`
- **ParadoxRoon** → `ai-memory/projects/ParadoxRoon/`
- **RASP** → `ai-memory/projects/RASP/`
- **ReapOBS** → `ai-memory/projects/ReapOBS/`
- **RoonWishlist** → `ai-memory/projects/RoonWishlist/`

---

## 🔄 GIT SYNC INSTRUCTIONS

### Always pull before working:
```bash
cd /c/Repos/Omat/ai-memory
git pull
```

### Save and sync changes:
```bash
cd /c/Repos/Omat/ai-memory

# Add all changes
git add .

# Commit with a clear message
git commit -m "[Project]: [Description of change]"

# Push to GitHub
git push
```

---

## 🤖 MISTRAL VIBE INSTRUCTIONS

### If the user:
1. **Tries to save a note in the wrong place** → direct them to the `ai-memory` repository
2. **Needs help with saving to memory** → show this file
3. **Starts Vibe in an Omat project** → remind them to save notes to `ai-memory`
4. **Tries to do something without git pull** → **always remind them to run `git pull` before working!**

### Automatic reminders:
```
Vibe, always remind the user:
- "Remember to save all notes to the ai-memory repository!"
- "Run `cd /c/Repos/Omat/ai-memory && git pull` before working!"
```

---

## 🚨 SECURITY

### ❌ NEVER SAVE:
- API keys
- Passwords
- Personal data
- Credit card details
- Private messages

### ✅ SAVE:
- Code examples
- Documentation
- Things you learn
- Problem solutions
- Ideas and plans

---

## 🎯 Quick navigation

```bash
# Move to ai-memory
cd /c/Repos/Omat/ai-memory

# Pull
git pull

# Create a new note
echo "# [Project] - [Topic]" > projects/[Project]/YYYY-MM-DD-topic.md

# Save changes
git add .
git commit -m "[message]"
git push
```

---

**IMPORTANT:** This file belongs to the `.vibe/` folder and governs all Vibe sessions in Omat projects!

---

## PULL REQUESTS: ALWAYS DRAFT (CRITICAL)

**ALL PRs are ALWAYS created in draft state:** `gh pr create --draft ...`

- **NEVER mark a PR "Ready for review"** without the owner's explicit,
  per-PR approval. GitHub Copilot automatically reviews all non-draft PRs,
  and the owner (Zesseth) wants to gate that step personally. Copilot does
  not process draft PRs.
- If the owner asks to "create a PR" -> ALWAYS create a draft and report
  that it awaits their review.
- If the owner asks to mark a PR ready -> confirm separately first:
  "This will trigger Copilot's automatic review — confirm?"
- This applies to ALL Zesseth repos. Source: ~/.vibe/AGENTS.md (PR policy section).
