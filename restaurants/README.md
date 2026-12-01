# Restaurant profiles

Each file in this folder describes one restaurant. The agent reads it at startup and injects it into the system prompt, so it can answer questions about opening hours, menus, dietary options and booking rules.

`demo_bistro.json` is a fictional restaurant used by the demo.

## Add a restaurant

1. Copy `demo_bistro.json` to `my_restaurant.json` and edit the values.
2. Set `RESTAURANT_ID=my_restaurant` in `.env`.
3. Restart the server. The profile is cached for the life of the process.

## Fields

- Required: `id`, `name`, `address`, `hours`.
- Optional: everything else. Leave a string empty when unknown and the agent will say it does not have the information.
- Booleans: `vegetarian`, `vegan`, `pmr`, `animals`, `terrace`, `same_day_booking`.
- `extra_info`: free text for anything else the agent should know (closures, seasonal menus, events).
