package com.cleansuite.cleantv.engine

data class ProfanityHit(
    val word: String,
    val masked: String,
    val severity: String
)

/**
 * On-device profanity matcher for zero-latency live Closed Caption filtering.
 */
object ProfanityMatcher {
    private val patterns: List<Pair<Regex, String>> = listOf(
        Regex("""\bmotherf[\*u@]ck(?:er|ers|ing|in|ed|s)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bf[\*u@]ck(?:er|ers|ing|in|ed|s|wit|tard)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bbullsh[\*i1]t(?:ting|ter|ters|ted|s)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bsh[\*i1]t(?:ty|tier|tiest|ting|ted|head|heads|hole|holes|s)?\b""", RegexOption.IGNORE_CASE) to "moderate",
        Regex("""\bb[\*i1]tch(?:es|ing|in|ed|y|ier|iest)?\b""", RegexOption.IGNORE_CASE) to "moderate",
        Regex("""\bassh[\*o0]le(?:s)?\b""", RegexOption.IGNORE_CASE) to "moderate",
        Regex("""\b(?:bad|dumb|jack|smart|kick|half-?)?ass(?:es)?\b""", RegexOption.IGNORE_CASE) to "mild",
        Regex("""\b(?:god)?damn(?:ed|it|ing)?\b""", RegexOption.IGNORE_CASE) to "mild",
        Regex("""\bjesus\s+christ\b""", RegexOption.IGNORE_CASE) to "moderate",
        Regex("""\boh\s+my\s+god\b""", RegexOption.IGNORE_CASE) to "mild",
        Regex("""\bhell\b""", RegexOption.IGNORE_CASE) to "mild",
        Regex("""\bpiss(?:ed|ing|y)?\b""", RegexOption.IGNORE_CASE) to "mild",
        Regex("""\bdouche(?:bag|bags)?\b""", RegexOption.IGNORE_CASE) to "moderate",
        Regex("""\bnigg(?:er|ers|a|as)\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bbastard(?:s)?\b""", RegexOption.IGNORE_CASE) to "moderate",
        Regex("""\bslut(?:s|ty|tier)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bwhore(?:s|d|ing)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bdick(?:s|head|heads|wad)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bcock(?:s|sucker|suckers)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bpuss(?:y|ies)\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bc[\*u@]nt(?:s)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\btwat(?:s)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bfagg?ot(?:s|ry)?\b""", RegexOption.IGNORE_CASE) to "severe",
        Regex("""\bcrap\b""", RegexOption.IGNORE_CASE) to "mild"
    )

    fun mask(word: String): String {
        val s = word.trim()
        if (s.length <= 2) return if (s.isEmpty()) "****" else "${s[0]}*"
        return s[0] + "*".repeat((s.length - 1).coerceAtMost(5))
    }

    fun findFirstMatch(text: String, customWords: List<String> = emptyList()): ProfanityHit? {
        if (text.isBlank()) return null
        for ((rx, sev) in patterns) {
            val m = rx.find(text)
            if (m != null) {
                return ProfanityHit(m.value, mask(m.value), sev)
            }
        }
        for (custom in customWords) {
            val clean = custom.trim()
            if (clean.length < 2) continue
            val rx = Regex("""\b${Regex.escape(clean)}\b""", RegexOption.IGNORE_CASE)
            val m = rx.find(text)
            if (m != null) {
                return ProfanityHit(m.value, mask(m.value), "moderate")
            }
        }
        return null
    }
}
