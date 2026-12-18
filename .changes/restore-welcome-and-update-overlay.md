---
bump: patch
---

- Restore the full-screen Welcome onboarding view (`WelcomeScreen` and `src/styles/welcome.css`) when no library folder is configured, with inline language switching and keyboard-accessible card buttons.
- Restore the `.empty-zaako` empty and filtered library states in `LibraryEmptyState` using localized strings instead of hardcoded English fallbacks.
- Restore the phased in-app update installation overlay (`UpdateInstallOverlay`) for both immediate and deferred updates, including double-`requestAnimationFrame` pre-IPC paint and error rollback.
