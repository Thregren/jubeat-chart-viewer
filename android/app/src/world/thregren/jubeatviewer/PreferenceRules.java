package world.thregren.jubeatviewer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
/** The bridge exposes viewer settings only, never paths or arbitrary preference names. */
public final class PreferenceRules {
    private static final Set<String> KEYS = new HashSet<String>(Arrays.asList(
        "renderQuality", "markerNormalSpeed", "marker", "metroSound", "metroVolume", "chordSound", "showCombo", "firstMarker", "showNumbers", "numPerfectOnly",
        "numScale", "numAlpha", "numGlowAlpha", "numCorner", "longHoldCountdown", "numColorMode", "numColor", "showChordGlow",
        "chordGlowStyle", "phraseMult", "phraseFloor", "phraseMax", "chordGlowPair", "settingsVersion",
        "autoPreview", "collapsed", "sort", "holdFilter", "levelFilter", "difficultyFilter", "sortDirection", "timelineFlatten"));
    private PreferenceRules() {}
    public static boolean allowed(String key, String value) {
        return key != null && key.startsWith("jubeat.") && KEYS.contains(key.substring(7)) &&
            (value == null || value.getBytes(StandardCharsets.UTF_8).length <= 4096);
    }
}
