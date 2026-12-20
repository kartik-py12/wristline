# kotlinx.serialization: keep generated serializers for our @Serializable classes.
-keepattributes *Annotation*, InnerClasses
-keepclassmembers class dev.kartik.claudewatch.** {
    *** Companion;
}
-keepclasseswithmembers class dev.kartik.claudewatch.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class dev.kartik.claudewatch.**$$serializer { *; }

# OkHttp ships its own consumer rules; these silence optional-platform warnings.
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
