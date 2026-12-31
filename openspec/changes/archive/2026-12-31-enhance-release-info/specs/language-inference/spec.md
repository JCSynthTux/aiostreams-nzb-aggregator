# language-inference Specification

## MODIFIED Requirements

### Requirement: Audio and subtitle language inference from release titles
Provide a pure, deterministic title-based language inference function modelled on Sonarr's TV and Radarr's movie `LanguageParser` design, with tables re-derived from scratch in TypeScript. Inference SHALL match whole tokens only, give explicit markers precedence over bare language tokens, classify tokens followed by subtitle markers as subtitles, add English for a qualifying non-adjacent `DL`, abstain when no concrete language matches, and never infer English from missing markers.

#### Scenario: Explicit audio marker wins over bare tokens
- **GIVEN** the movie title `Movie.2024.GERMAN.DL.1080p`
- **WHEN** languages are inferred for kind `movie`
- **THEN** audio is `["German","English"]` and subs is `[]`
- **AND** confidence is `high`

#### Scenario: Bare language token after anchor
- **GIVEN** the TV title `Show.1x19.ita.720p`
- **WHEN** languages are inferred for kind `tv`
- **THEN** audio is `["Italian"]` and confidence is `high`

#### Scenario: Multi-language list collects all languages
- **GIVEN** the movie title `Movie.2024.ENG-ITA-FRA.1080p`
- **WHEN** languages are inferred for kind `movie`
- **THEN** audio is `["English","Italian","French"]`

#### Scenario: Subtitle marker classifies preceding languages as subtitles
- **GIVEN** the title `Movie.2024.Ger.Eng.Sub.1080p`
- **WHEN** languages are inferred for kind `movie`
- **THEN** audio is `[]` and subs is `["German","English"]`
- **AND** the subtitle tokens do not count as audio

#### Scenario: French VF markers are audio while VOSTFR is subtitles
- **GIVEN** titles `Movie.2024.TrueFrench.1080p` and `Movie.2024.VOSTFR.1080p`
- **WHEN** languages are inferred for kind `movie`
- **THEN** the first has audio `["French"]`
- **AND** the second has audio `[]` and subs `["French"]`

#### Scenario: Non-adjacent DL adds English after the anchor
- **GIVEN** the TV title `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **WHEN** languages are inferred for kind `tv`
- **THEN** audio is `["German","English"]` and subs is `[]`
- **AND** confidence is `high`
- **AND** `matched` includes `DL(non-adjacent)`

#### Scenario: Non-adjacent DL works with WEB-DL beside a separate DL token
- **GIVEN** the movie title `Movie.2024.French.1080p.WEB-DL.DL`
- **WHEN** languages are inferred for kind `movie`
- **THEN** audio is `["French","English"]` and confidence is `high`
- **AND** `matched` includes `DL(non-adjacent)`

#### Scenario: Non-adjacent DL abstains without a concrete DL language
- **GIVEN** titles `Movie.2024.1080p.WEB-DL`, `Movie.2024.1080p.WEB-DL.DL`, `Movie.2024.German.1080p.WEB-DL`, `Movie.2024.Russian.1080p.DL`, `Movie.2024.German.1080p.ML`, and `Movie.2024.English.German.1080p.DL`
- **WHEN** languages are inferred for kind `movie`
- **THEN** `Movie.2024.1080p.WEB-DL`, `Movie.2024.1080p.WEB-DL.DL` and `Movie.2024.1080p.ML`-style titles without a language abstain (or omit English)
- **AND** `Movie.2024.German.1080p.WEB-DL` gives only `["German"]`
- **AND** `Movie.2024.Russian.1080p.DL` gives only `["Russian"]` (not a DL-language)
- **AND** `Movie.2024.German.1080p.ML` gives only `["German"]` (`ML` never adds English)
- **AND** `Movie.2024.English.German.1080p.DL` stays `["English","German"]` (explicit multi-language list)

#### Scenario: Ambiguous markers abstain
- **GIVEN** titles `Movie.2024.MULTI.1080p`, `Movie.2024.1080p.WEB-DL`, `Movie.2024.DL.1080p`, and `Movie.2024.Original.1080p`
- **WHEN** languages are inferred for kind `movie`
- **THEN** audio is `[]`, subs is `[]`, and confidence is `none` for each
- **AND** `WEB-DL` never counts as the `DL` marker

#### Scenario: No markers abstain and never default to English
- **GIVEN** an unmarked English scene title such as `Movie.2024.1080p.BluRay.x264-GROUP`
- **WHEN** languages are inferred for kind `movie`
- **THEN** audio is `[]`, subs is `[]`, and confidence is `none`

#### Scenario: False-positive guards and anchors
- **GIVEN** `The.Italian.Job.2003.1080p` (movie), `Show.S01E14.Germany.HDTV` (tv), and titles containing `Design`, `Space`, `Police`, or `Russia`
- **WHEN** languages are inferred
- **THEN** each abstains with confidence `none`
- **AND** tokens before the movie year anchor or TV episode anchor are never treated as language markers

#### Scenario: Anchorless scans lower confidence
- **GIVEN** `Movie.German.DL.1080p` with no year token and kind `movie`
- **WHEN** languages are inferred
- **THEN** audio is `["German","English"]` and confidence is `medium`

#### Scenario: TV and movie tables differ
- **GIVEN** the title `Show.S01E01.EN.1080p`
- **WHEN** languages are inferred for kind `tv` and kind `movie`
- **THEN** kind `tv` abstains (movie-only `EN` token)
- **AND** kind `movie` with `Movie.2024.ES.1080p` infers Spanish while `Movie.2024.DTS.ES.1080p` does not

#### Scenario: Brazil and latino names normalise for AIOStreams
- **GIVEN** titles containing `Dublado`, `Brazilian`, `pt-BR`, or `latino`
- **WHEN** languages are inferred
- **THEN** Brazilian markers emit `Portuguese (Brazil)`
- **AND** latino markers emit `Latino` (not `Spanish (Latino)`)
