[CmdletBinding()]
param(
    [string]$InputTextPath,
    [string]$OutputWavPath,
    [string]$OutputMarksPath,
    [string]$Voice = "",
    [int]$Rate = 0,
    [int]$Volume = 100,
    [switch]$ListVoices
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Speech

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    if ($ListVoices) {
        $voices = @($synth.GetInstalledVoices() | ForEach-Object {
            [PSCustomObject]@{
                name = $_.VoiceInfo.Name
                culture = $_.VoiceInfo.Culture.Name
                gender = $_.VoiceInfo.Gender.ToString()
                age = $_.VoiceInfo.Age.ToString()
                enabled = $_.Enabled
            }
        })
        $voices | ConvertTo-Json -Depth 4 -Compress
        exit 0
    }

    if (-not $InputTextPath -or -not $OutputWavPath -or -not $OutputMarksPath) {
        throw "InputTextPath, OutputWavPath, and OutputMarksPath are required."
    }

    $text = [System.IO.File]::ReadAllText($InputTextPath, [System.Text.Encoding]::UTF8)
    [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($OutputWavPath)) | Out-Null
    [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($OutputMarksPath)) | Out-Null

    if ($Voice) { $synth.SelectVoice($Voice) }
    $synth.Rate = [Math]::Max(-10, [Math]::Min(10, $Rate))
    $synth.Volume = [Math]::Max(0, [Math]::Min(100, $Volume))

    $marks = New-Object System.Collections.ArrayList
    $handler = {
        param($sender, $eventArgs)
        [void]$marks.Add([PSCustomObject]@{
            text = $eventArgs.Text
            audioPositionMs = [Math]::Round($eventArgs.AudioPosition.TotalMilliseconds)
            charStart = $eventArgs.CharacterPosition
            charLength = $eventArgs.CharacterCount
        })
    }
    $synth.add_SpeakProgress($handler)
    $synth.SetOutputToWaveFile($OutputWavPath)
    $synth.Speak($text)
    $synth.SetOutputToNull()
    $synth.remove_SpeakProgress($handler)

    $payload = [PSCustomObject]@{
        provider = "windows-sapi"
        voice = $synth.Voice.Name
        culture = $synth.Voice.Culture.Name
        marks = @($marks)
    }
    $json = $payload | ConvertTo-Json -Depth 5
    [System.IO.File]::WriteAllText($OutputMarksPath, $json, (New-Object System.Text.UTF8Encoding($false)))
}
finally {
    $synth.Dispose()
}
