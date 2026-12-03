"""Curated pool of 100 Bulgarian first names for newly spawned T3 agent threads."""

from __future__ import annotations

import random
from collections.abc import Iterable

BULGARIAN_NAMES: tuple[str, ...] = (
    # 50 male names
    "Aleksandar",
    "Angel",
    "Anton",
    "Asen",
    "Atanas",
    "Blagovest",
    "Bogdan",
    "Bozhidar",
    "Boyko",
    "Boris",
    "Borislav",
    "Boyan",
    "Valentin",
    "Vasil",
    "Velin",
    "Ventsislav",
    "Viktor",
    "Vladimir",
    "Valko",
    "Georgi",
    "Damyan",
    "Daniel",
    "Deyan",
    "Dimitar",
    "Dobromir",
    "Dragomir",
    "Emil",
    "Zhivko",
    "Zdravko",
    "Ivaylo",
    "Ivan",
    "Iliya",
    "Yoan",
    "Yordan",
    "Kaloyan",
    "Kiril",
    "Konstantin",
    "Krasimir",
    "Krum",
    "Lyubomir",
    "Maksim",
    "Marin",
    "Martin",
    "Milen",
    "Mihail",
    "Nikola",
    "Nikolay",
    "Ognyan",
    "Petar",
    "Strahil",
    # 50 female names
    "Adelina",
    "Aleksandra",
    "Albena",
    "Antonia",
    "Biliana",
    "Boryana",
    "Valentina",
    "Vanya",
    "Vasilena",
    "Velina",
    "Veronika",
    "Vesela",
    "Viktoria",
    "Gabriela",
    "Gergana",
    "Daniela",
    "Darina",
    "Denitsa",
    "Desislava",
    "Diana",
    "Elena",
    "Elitsa",
    "Zornitsa",
    "Ivana",
    "Ivelina",
    "Yoana",
    "Kalina",
    "Kamelia",
    "Katerina",
    "Kremena",
    "Kristina",
    "Lilia",
    "Lora",
    "Magdalena",
    "Maria",
    "Mila",
    "Milena",
    "Mihaela",
    "Nadezhda",
    "Nevena",
    "Nikol",
    "Petya",
    "Plamena",
    "Radina",
    "Radostina",
    "Raya",
    "Ralitsa",
    "Silvia",
    "Simona",
    "Yana",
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
