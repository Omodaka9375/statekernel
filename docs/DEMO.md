# StateKernel Demo Walkthrough

> 1-minute screencast storyboard demonstrating offset-keyed re-render isolation

## Setup

1. Run `pnpm dev`
2. Open `http://localhost:5173` in Chrome
3. Position browser to show all six cards (UserName, UserAge, Counter, Permissions, UserBio, UndoControls)

## Scene 1: Initial State (0:00 - 0:10)

**Show:** The demo app with six cards. Each card displays:

- Field name and memory offset (e.g., `user_name @0xA024`)
- Current value
- Render count badge showing "renders: 1"

**Narrate:** "StateKernel stores all state in a SharedArrayBuffer. Each component subscribes to a specific byte offset and only re-renders when that exact offset changes."

## Scene 2: Counter Isolation (0:10 - 0:25)

**Action:** Click the `++ INCREMENT` button 5 times rapidly.

**Show:**

- Counter card: value increases 0 → 1 → 2 → 3 → 4 → 5, render count increases
- UserName card: render count stays at 1
- UserAge card: render count stays at 1
- Permissions card: render count stays at 1

**Narrate:** "Watch the render counters. As I increment the counter, only the Counter component re-renders. The UserName, UserAge, and Permissions cards don't re-render because their offsets weren't touched."

## Scene 3: UserName Isolation (0:25 - 0:40)

**Action:** Type "Alice" in the UserName input.

**Show:**

- UserName card: input shows "Alice", render count increases with each keystroke
- Counter card: render count unchanged
- Permissions card: render count increases (because NAMED flag toggled from false → true)

**Narrate:** "Now I'll type a name. The UserName component re-renders on each keystroke. The Counter stays untouched. But notice—Permissions re-renders once when the NAMED flag activates. That's the kernel-side side-effect running automatically."

## Scene 4: Age + Permission Thresholds (0:40 - 0:55)

**Action:** Enter age 25, then change to 70.

**Show:**

- UserAge card: value changes, render count increases
- Permissions card: ADULT flag activates at 25; ELDER flag activates at 70
- Counter and UserName: render counts unchanged

**Narrate:** "Setting age to 25 triggers the ADULT permission. Changing to 70 adds ELDER. These derived values are computed in the Kernel—the UI just reads the result. Zero JavaScript computation on the main thread."

## Scene 5: The Hex Badges (0:55 - 1:00)

**Action:** Point to the hex badges and memory indicators.

**Show:**

- Counter hex badge: `0x00000005`
- Permissions bitmask: `0b00000111`
- Memory offset indicators: `@0xA048`, `@0xA04C`

**Narrate:** "Every value is a direct read from linear memory at these byte offsets. No object allocation, no garbage collection pressure—just typed array views into shared memory."

## Key Takeaways

1. **Render isolation:** Components only re-render when their subscribed offset changes
2. **Derived state:** Kernel computes permissions automatically
3. **Zero-copy reads:** Values read directly from SAB via TypedArrays
4. **Memory transparency:** Offsets and binary representations visible in UI
