"""What the player is told. Everything the agent knows about the task is in this file
plus what the game itself prints."""

INSTRUCTIONS = """\
You are playing a single-player puzzle game: a hero climbs a tower of 50 floors.

## Goal
{goal}
Your result is measured by the highest floor you reach. If you clear the tower, the
health you have left at the end is your score, and more is better.

## The game
- Each floor is a 13x13 grid. Coordinates are (x,y): x grows to the right, y grows
  downward, (0,0) is the top-left corner.
- You move one cell at a time. Moving into something interacts with it:
    a door      opens if you hold a key of its colour. The key is used up and you stay
                where you are; step again to walk through.
    an item     is picked up as you step onto it.
    a monster   is fought. If you win you end up in its cell.
    stairs      take you to another floor.
    a character talks to you, and may ask you to choose something.
- Fights have no randomness. You always strike first.
    your damage per round = your atk - monster def      (if this is 0 or less you cannot fight it)
    rounds                = ceil(monster hp / your damage per round)
    hp you lose           = (rounds - 1) * max(monster atk - your def, 0)
  You cannot start a fight that would cost as much hp as you have or more. Some monsters
  have special abilities that change this; the monster manual names them.
- Nothing comes back. Keys, potions, gems and gold are limited, monsters stay dead, and a
  spent key is gone. The order in which you do things decides how far you get: a choice
  that looks harmless can leave you stuck many floors later.
- You see only the floors you have visited. Early on you do not have the monster manual;
  once you own it, `show` lists every monster's stats and what fighting it would cost you
  right now.
- Not everything is visible. Some walls are not what they seem, and some events fire only
  under particular conditions. Characters you meet give hints; read what they say. The
  game's own text is in Chinese.
- The game has scripted story moments in which characters talk, move you somewhere else or
  change your stats. They are part of the game, not errors.

## Playing
Use the `tower` tool. Its argument is one command line:

  show [floor]     the current floor in full, or a floor you have already visited
  <actions...>     one or more actions separated by spaces, run in order:
                     u d l r      step up/down/left/right; uurrd is five steps
                     g<x>,<y>     teleport to an empty cell you could walk to without
                                  passing a door, monster, item, character or harmful cell
                     use:<id>     use an item you carry, by its id as shown in [brackets]
                     fly:<n>      fly to floor n (needs the flying item; has its own rules)
                     pick:<n>     answer a choice the game is asking
                     num:<n>      answer with a number when the game asks for one
                     face:<u|d|l|r>  turn without moving
  undo [n]         take back the last n actions (default 1)
  save <name>      remember this point;  load <name> returns to it;  saves lists them
  restart          go back to the very beginning
  status           one-line summary

After an action the tool prints what happened and what changed. It prints the whole floor
only when you arrive on a floor or ask with `show`. A step into a wall is reported and
otherwise harmless. If an action is impossible (a teleport that cannot be made, an item
that cannot be used, a move that would kill you) the tool says so and nothing is applied
from that action onward. The same holds when an action sets something off: if the game
asks you a question, or somebody speaks, the tool says at which cell it happened and the
actions after it are not applied, so that you can look at what changed before going on. "route: N actions" counts single
actions, not commands.

Undo, save and load cost nothing and are unlimited. Use them freely: try a fight to see
what it costs, scout ahead, then go back and take the better line.

## Notes
This is a long game and your conversation history will be shortened along the way. Keep
what you will need later (plans, discoveries, the state of each floor, what the characters
said) in your notes with `write_notes`, and read them back with `read_notes`. Notes
survive when the history is shortened.

## Finishing
{finishing}{budget}
"""

GOAL_CLEAR = "Climb as high as you can, and ultimately defeat the boss on floor 50."
GOAL_FLOOR = "Reach floor {floor}. Getting there with more health, attack and defence is better."

CONTINUE = (
    "You have not finished: keep playing with the `tower` tool. "
    "If you have cleared the tower or cannot get any further, call `{finish}`."
)


FINISH_WITH_TOOL = (
    "Call `{finish}` when you have cleared the tower, or when you are certain you cannot get\n"
    "any further. Until then keep playing."
)
FINISH_BY_STOPPING = (
    "When you have cleared the tower, or are certain you cannot get any further, end with a\n"
    "short final report. Until then keep playing. Do not stop to ask questions: nobody will\n"
    "answer, and stopping ends the run."
)


def render_instructions(target_floor: int, finish: str | None, budget_lines: list[str]) -> str:
    """`finish` is the name of the tool that ends the run, or None when the agent ends it by stopping."""
    goal = GOAL_CLEAR if target_floor >= 50 else GOAL_FLOOR.format(floor=target_floor)
    finishing = FINISH_WITH_TOOL.format(finish=finish) if finish else FINISH_BY_STOPPING
    budget = ""
    if budget_lines:
        budget = "\n\n## Budget\n" + "\n".join("- " + line for line in budget_lines) + (
            "\nThe run ends when a limit is hit; your result is whatever you have reached by then."
        )
    return INSTRUCTIONS.format(goal=goal, finishing=finishing, budget=budget)
