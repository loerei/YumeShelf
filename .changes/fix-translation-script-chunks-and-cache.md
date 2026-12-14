---
bump: patch
---

- Prevent mixed-script translation chunks from misleading provider language auto-detection by grouping batch items by script bucket before chunking in `@yumeshelf/translator`.
- Stop caching suspicious non-target-script identity translations (`source === translated`) in `TranslationPipeline` and `FileTranslationCache`, and self-heal previously poisoned v2 cache entries on load.
