"""Curated pool of 100 Bulgarian first names for newly spawned T3 agent threads."""

from __future__ import annotations

import random
from collections.abc import Iterable

BULGARIAN_NAMES: tuple[str, ...] = (
    # 50 male names
    "Александър",
    "Ангел",
    "Антон",
    "Асен",
    "Атанас",
    "Благовест",
    "Богдан",
    "Божидар",
    "Бойко",
    "Борис",
    "Борислав",
    "Боян",
    "Валентин",
    "Васил",
    "Велин",
    "Венцислав",
    "Виктор",
    "Владимир",
    "Вълко",
    "Георги",
    "Дамян",
    "Даниел",
    "Деян",
    "Димитър",
    "Добромир",
    "Драгомир",
    "Емил",
    "Живко",
    "Здравко",
    "Ивайло",
    "Иван",
    "Илия",
    "Йоан",
    "Йордан",
    "Калоян",
    "Кирил",
    "Константин",
    "Красимир",
    "Крум",
    "Любомир",
    "Максим",
    "Марин",
    "Мартин",
    "Милен",
    "Михаил",
    "Никола",
    "Николай",
    "Огнян",
    "Петър",
    "Страхил",
    # 50 female names
    "Аделина",
    "Александра",
    "Албена",
    "Антония",
    "Биляна",
    "Боряна",
    "Валентина",
    "Ваня",
    "Василена",
    "Велина",
    "Вероника",
    "Весела",
    "Виктория",
    "Габриела",
    "Гергана",
    "Даниела",
    "Дарина",
    "Деница",
    "Десислава",
    "Диана",
    "Елена",
    "Елица",
    "Зорница",
    "Ивана",
    "Ивелина",
    "Йоана",
    "Калина",
    "Камелия",
    "Катерина",
    "Кремена",
    "Кристина",
    "Лилия",
    "Лора",
    "Магдалена",
    "Мария",
    "Мила",
    "Милена",
    "Михаела",
    "Надежда",
    "Невена",
    "Никол",
    "Петя",
    "Пламена",
    "Радина",
    "Радостина",
    "Рая",
    "Ралица",
    "Силвия",
    "Симона",
    "Яна",
)


def pick_bulgarian_name(
    used_names: Iterable[str] = (),
    rng: random.Random | None = None,
) -> str:
    """Pick a random Bulgarian name, avoiding names currently in use when possible."""
    chooser = rng if rng is not None else random
    taken = {name.strip().lower() for name in used_names if name and name.strip()}
    available = [name for name in BULGARIAN_NAMES if name.lower() not in taken]
    if available:
        return chooser.choice(available)
    base = chooser.choice(BULGARIAN_NAMES)
    idx = 2
    while f"{base} {idx}".lower() in taken:
        idx += 1
    return f"{base} {idx}"
