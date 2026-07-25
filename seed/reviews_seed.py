"""Synthetic review text fragments for seeding.

These are hand-written, not scraped from Yelp/Google (those datasets are
academic-use-only per brief §9) — they exist purely to make the demo feel
real. Templates are bucketed by rating so the generator can skew negative
during the struggling scenario's dinner-rush incidents.
"""

POSITIVE = [
    "Been coming here for years, the {dish} never disappoints.",
    "Best {dish} in the neighborhood, hands down.",
    "Friendly staff and the food came out fast even on a busy night.",
    "Generous portions and the flavors are always on point.",
    "My go-to spot for {dish} — consistent every time.",
]

NEUTRAL = [
    "Food was fine, nothing special. {dish} was okay.",
    "Decent place, service was a bit slow but the {dish} made up for it.",
    "Average experience overall, might come back.",
    "The {dish} was good but pricier than I expected.",
]

NEGATIVE = [
    "Waited almost 45 minutes for our {dish} on a Friday night, table next to us waited even longer.",
    "Food came out cold, especially the {dish}. Kitchen seemed overwhelmed.",
    "Only one server for the whole dining room during dinner rush, felt bad for her honestly.",
    "Ordered {dish} online and it sat at the counter for 20 minutes before anyone noticed.",
    "Used to love this place but the last two visits the service was really slow.",
    "The {dish} was fine but we had to ask three times for water and napkins.",
    "Understaffed on a Saturday night, food took forever to come out.",
    "{dish} was lukewarm and the table wasn't cleared for a while after we finished.",
]

DISH_PLACEHOLDERS = [
    "orange chicken",
    "pad see ew",
    "beef noodle soup",
    "General Tso's chicken",
    "dumplings",
    "fried rice",
    "pho",
    "mapo tofu",
    "sesame chicken",
    "spring rolls",
]


def render(template: str, rng) -> str:
    return template.format(dish=rng.choice(DISH_PLACEHOLDERS))
