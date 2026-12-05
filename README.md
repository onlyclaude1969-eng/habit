# Habit

Habit-Tracker für Android, der alles im **eigenen Notion** speichert. Erinnert per Benachrichtigung, abhaken direkt in der Benachrichtigung („Erledigt ✓“) oder in der App.

**Download:** https://github.com/onlyclaude1969-eng/habit/releases/latest/download/habit.apk

## Tagebuch
Reiter „Tagebuch“: Momente mit Text, Tags, Fotos und kurzen Clips (bis 60 s) festhalten und später durchsuchen. Die App legt in Notion die Datenbank „Tagebuch“ an (neben „Gewohnheiten“). Tags kommen aus der Spalte „Tags“ – in der App hinzufügen, in Notion umbenennen oder löschen. Clips, die größer sind als das Upload-Limit des Notion-Workspace (kostenlos: 5 MB), verkleinert die App vor dem Hochladen (dauert etwa so lange wie der Clip). Abends erinnert die App, wenn heute noch kein Moment eingetragen ist (Uhrzeit im Reiter einstellbar).

## Ohne Notion
Beim Start „Ohne Notion starten“ wählen: alles bleibt nur auf dem Handy. Sicherung über Einstellungen → „Sicherung kopieren“. Später „Mit Notion verbinden“ überträgt alles nach Notion.

## Einrichtung mit Notion (für jeden Nutzer)
1. APK herunterladen und installieren (Installation aus „unbekannten Quellen“ erlauben).
2. Auf notion.so/profile/integrations eine interne Integration „Habit“ anlegen und den Schlüssel (`ntn_…`) kopieren.
3. In Notion die Seite, unter der die Daten liegen sollen, mit der Integration verbinden (••• → Verbindungen).
4. App öffnen, Schlüssel einfügen. Gibt es Datenbanken „Gewohnheiten“ und „Habit-Log“, werden sie genutzt, sonst angelegt.

Der Schlüssel bleibt nur auf dem Handy.

## Technik
- Capacitor 8 (Web-UI in `www/`, Logik in `src/`), Notion-API direkt (Version 2022-06-28).
- Erinnerungen: lokale Benachrichtigungen, 14 Tage im Voraus geplant, bei jedem Öffnen neu.
- Build: GitHub Actions (`.github/workflows/build.yml`) baut bei jedem Push auf `main` eine signierte APK und ersetzt das Release `latest`. Build-Log landet im Branch `ci-logs`.
- Signatur: `android/keystore/habit-release.jks`. Hinweis: liegt öffentlich im Repo – vor einer breiten Weitergabe in ein GitHub-Secret verschieben.
