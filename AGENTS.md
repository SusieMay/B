# Zasady Git i Commitów

1. Po zakończeniu wprowadzania jakichkolwiek zmian w kodzie i przed zakończeniem zadania MUSISZ zaktualizować repozytorium zdalne normalnym commitem i zwykłym pushem.
2. Nazwa commita musi mieć format `<NAZWA_REPO><NUMER>`. Nazwy repozytoriów: `A`, `B`, `I`, `S`, `F`. Każdy kolejny commit w tym repozytorium otrzymuje kolejny numer, np. `B1`, `B2`, `B3`.
3. Przed commitowaniem sprawdź ostatnią wiadomość commita. Jeśli nie ma jeszcze numerowanego commita, bieżący commit powinien mieć numer `1`; jeśli ma format `<NAZWA><NUMER>`, zwiększ numer o jeden (np. `B1` → `B2`).
4. Nie squashuj historii i nie wykonuj force push. Komituj standardowym `git commit -m "B2"`, a następnie `git push origin main`.
