# Requirements Document

## Introduction

Emergency Department Finder (ED_Finder) is a free, public, mobile-first web application hosted on AWS Amplify. A person opens a URL on their phone, without installing an app or signing in. ED_Finder detects their location and recommends the hospital emergency department (ED) that they can most likely be seen at soonest.

Inside a Service_Area (a region where a government publishes ED wait times, starting with Australian state health departments), ED_Finder combines the published wait time with the current driving time to each nearby ED and recommends the ED with the lowest total. Outside a Service_Area, ED_Finder finds the 5 nearest EDs using a mapping provider and recommends the one with the shortest travel time. In both modes, ED_Finder explains why it chose the ED, then offers directions that open in the device's default mapping application.

The application is anonymous. It has no user accounts, no sign-in, and no Amazon Cognito. Because it calls paid mapping APIs on behalf of anonymous users, it protects itself against abuse and caches data to stay within the AWS free tier and a low monthly mapping cost. A prominent emergency-call option and a no-medical-advice disclaimer are always visible.

## Glossary

- **ED_Finder**: The complete application described in this document, made up of the Web_Client and the Backend_Service.
- **Web_Client**: The mobile-first browser front end served from the ED_Finder URL.
- **Backend_Service**: The server-side component, hosted on AWS through Amplify, that fetches wait times, calls the Mapping_Provider, and computes recommendations.
- **User**: Any anonymous person using ED_Finder through a mobile or desktop browser.
- **User_Location**: The latitude and longitude used for a search, obtained from the browser Geolocation API or from Manual_Location_Entry.
- **Manual_Location_Entry**: A single text field where the User types a suburb, town, or postcode when device location is unavailable.
- **Geocoder**: The capability of the Mapping_Provider that converts a typed place name or postcode into a latitude and longitude.
- **Mapping_Provider**: Google Maps Platform capabilities used server-side: the Routes API route matrix for travel-time calculation, and the Google Maps MCP server (Maps Experience agent tools) for nearby ED search. The geocoding provider for Manual_Location_Entry is defined in the design.
- **Route_Matrix_Request**: One Routes API `computeRouteMatrix` call with the User_Location as the single origin and every Candidate_ED as a destination.
- **Google_Maps_Attribution**: The Google Maps logo or text, and the source links returned with Maps MCP results, that Google requires to be shown with Google Maps content.
- **Travel_Time**: The estimated driving time, in minutes, from the User_Location to an ED, using current traffic conditions as returned by the Mapping_Provider.
- **Service_Area**: A geographic region, defined in configuration, for which at least one Wait_Time_Source publishes ED wait times. The first Service_Areas are Australian states and territories.
- **Service_Area_Registry**: The configuration that lists each Service_Area, its boundary, its Wait_Time_Sources, its local emergency number, and the EDs it covers.
- **Wait_Time_Source**: A government web page or API that publishes ED wait times, together with the Wait_Time_Parser that reads it.
- **Wait_Time_Parser**: The component that converts the content of one Wait_Time_Source into Wait_Time_Records.
- **Wait_Time_Record**: The normalized form of one ED's published wait time: ED identifier, ED name, address, latitude, longitude, wait time in minutes, the source's published last-updated timestamp, and the Wait_Time_Source identifier.
- **Wait_Time_Formatter**: The component that serializes Wait_Time_Records into the stored and transmitted representation.
- **Wait_Time_Cache**: Server-side storage of the most recent Wait_Time_Records for each Wait_Time_Source.
- **Cache_TTL**: The maximum age of Wait_Time_Cache entries before the Backend_Service refreshes them from the Wait_Time_Source. Default 5 minutes, configurable per Wait_Time_Source.
- **Stale_Threshold**: The maximum age of a source's published last-updated timestamp before a Wait_Time_Record is treated as stale. Default 60 minutes, configurable per Wait_Time_Source.
- **Candidate_ED**: An ED considered for recommendation in a single search.
- **Candidate_Radius**: The maximum straight-line distance from the User_Location for an ED to be a Candidate_ED in Service_Area mode. Default 50 kilometres, configurable per Service_Area.
- **Max_Candidates**: The maximum number of Candidate_EDs for which Travel_Time is requested in one search. Default 10.
- **Total_Time_Estimate**: For a Candidate_ED with a non-stale Wait_Time_Record, the published wait time in minutes plus the Travel_Time in minutes.
- **Recommendation_Engine**: The component of the Backend_Service that ranks Candidate_EDs and selects the Recommended_ED.
- **Recommended_ED**: The single Candidate_ED that the Recommendation_Engine selects.
- **Recommendation_Reason**: A plain-language sentence shown to the User that states why the Recommended_ED was selected, including the figures used.
- **Directions_Launcher**: The Web_Client component that opens directions to an ED in the device's default mapping application.
- **Emergency_Call_Button**: A control, always visible in the Web_Client, that starts a phone call to the local emergency number.
- **Disclaimer**: A short statement that ED_Finder does not provide medical advice and that the User should call the local emergency number in a life-threatening emergency.
- **Rate_Limiter**: The Backend_Service component that limits the number of search requests accepted from a single client within a time window.
- **Search_Request**: One request from the Web_Client to the Backend_Service to produce a recommendation for a User_Location.
- **Search_Reference**: A random identifier assigned to one Search_Request, used to find its trace and decision record. It is not linked to the client's IP address or device.

## Requirements

### Requirement 1: Open the application without installation or sign-in

**User Story:** As a User in a stressful situation, I want to open a link on my phone and start immediately, so that I do not waste time installing an app or creating an account.

#### Acceptance Criteria

1. WHEN a User opens the ED_Finder URL in a mobile browser, THE Web_Client SHALL display the start screen without requiring installation, account creation, or sign-in.
2. THE ED_Finder SHALL serve every feature to anonymous Users without authentication.
3. THE Web_Client SHALL render a single-column layout that fits a viewport 320 CSS pixels wide without horizontal scrolling.
4. THE Web_Client SHALL display the start screen with one primary action labelled "Find the best emergency department" and one sentence of instructions.

### Requirement 2: Detect the User's location

**User Story:** As a User, I want the app to find my location automatically, so that I get a recommendation without typing.

#### Acceptance Criteria

1. WHEN the User selects the primary action on the start screen, THE Web_Client SHALL request the device location through the browser Geolocation API.
2. WHEN the browser Geolocation API returns a position, THE Web_Client SHALL send a Search_Request containing that position as the User_Location.
3. IF the User denies location permission, THEN THE Web_Client SHALL display Manual_Location_Entry with one sentence explaining that the User can type a suburb, town, or postcode.
4. IF the browser Geolocation API returns no position within 10 seconds, THEN THE Web_Client SHALL display Manual_Location_Entry.
5. IF the browser does not support the Geolocation API, THEN THE Web_Client SHALL display Manual_Location_Entry.
6. WHILE the Web_Client is waiting for a position or a recommendation, THE Web_Client SHALL display a progress indicator with a one-line status message.

### Requirement 3: Manual location entry

**User Story:** As a User who cannot or will not share device location, I want to type where I am, so that I still get a recommendation.

#### Acceptance Criteria

1. WHEN the User submits text in Manual_Location_Entry, THE Backend_Service SHALL convert the text to a User_Location using the Geocoder.
2. IF the Geocoder returns more than one match for the submitted text, THEN THE Web_Client SHALL display up to 5 matches for the User to choose from.
3. IF the Geocoder returns no match for the submitted text, THEN THE Web_Client SHALL display a message asking the User to check the spelling or enter a postcode.
4. IF the submitted text is empty or longer than 100 characters, THEN THE Web_Client SHALL reject the submission and display the accepted input format.

### Requirement 4: Determine the Service_Area

**User Story:** As a User, I want the app to use official wait times when they exist for my area, so that the recommendation reflects how busy each ED is.

#### Acceptance Criteria

1. WHEN the Backend_Service receives a Search_Request, THE Backend_Service SHALL determine whether the User_Location falls inside a Service_Area defined in the Service_Area_Registry.
2. WHEN the User_Location falls inside a Service_Area, THE Backend_Service SHALL process the Search_Request in Service_Area mode as defined in Requirement 7.
3. WHEN the User_Location falls outside every Service_Area, THE Backend_Service SHALL process the Search_Request in global mode as defined in Requirement 8.
4. WHEN the User_Location falls inside more than one Service_Area, THE Backend_Service SHALL use the Wait_Time_Records from every matching Service_Area to build the Candidate_ED list.
5. THE Service_Area_Registry SHALL allow a new Service_Area and its Wait_Time_Sources to be added through configuration and a new Wait_Time_Parser, without changes to the Recommendation_Engine.
6. THE first release SHALL include a Western Australia Service_Area whose Wait_Time_Source is the WA Health "Emergency department live activity" page, covering every ED listed on that page. A Queensland Service_Area was added on 6 December 2026, whose Wait_Time_Source is Queensland Health's "Queensland Open Hospitals" facility pages, covering every emergency department listed there (minor injury and illness clinics are excluded).
7. THE Service_Area_Registry SHALL record, for each ED that serves only a specific group (children, or women's and maternity emergencies), that restriction.

### Requirement 5: Retrieve and parse published wait times

**User Story:** As a User inside a Service_Area, I want the app to use the latest government-published wait times, so that the recommendation is based on official data.

#### Acceptance Criteria

1. WHEN the Wait_Time_Cache entry for a Wait_Time_Source is missing or older than the Cache_TTL, THE Backend_Service SHALL fetch the Wait_Time_Source and replace the Wait_Time_Cache entry with the newly parsed Wait_Time_Records.
2. WHEN the Wait_Time_Cache entry for a Wait_Time_Source is younger than the Cache_TTL, THE Backend_Service SHALL use the cached Wait_Time_Records without fetching the Wait_Time_Source.
3. WHEN a Wait_Time_Source returns content in its documented format, THE Wait_Time_Parser SHALL produce one Wait_Time_Record for each ED listed in the content.
4. IF a Wait_Time_Source returns content that does not match its documented format, THEN THE Wait_Time_Parser SHALL return a descriptive parse error that identifies the Wait_Time_Source.
5. IF the content for one ED in a Wait_Time_Source is missing a wait time, THEN THE Wait_Time_Parser SHALL produce a Wait_Time_Record for that ED with the wait time marked as unavailable and continue parsing the remaining EDs.
6. THE Wait_Time_Formatter SHALL serialize Wait_Time_Records into the representation stored in the Wait_Time_Cache and returned to the Web_Client.
7. FOR ALL valid Wait_Time_Records, serializing with the Wait_Time_Formatter and then deserializing SHALL produce an equivalent Wait_Time_Record (round-trip property).
8. THE Wait_Time_Parser SHALL convert every published wait time into whole minutes and every published timestamp into an ISO 8601 timestamp with a UTC offset.
9. WHEN the Backend_Service fetches a Wait_Time_Source, THE Backend_Service SHALL identify itself with a descriptive user agent and fetch each Wait_Time_Source at most once per Cache_TTL.

### Requirement 6: Handle stale or unavailable wait-time data

**User Story:** As a User, I want to know how current the wait times are and still get a recommendation when official data is missing, so that I can trust the result.

#### Acceptance Criteria

1. THE Web_Client SHALL display, for each Candidate_ED that has a Wait_Time_Record, the source's published last-updated time in the User's local time.
2. IF a Wait_Time_Record has a published last-updated timestamp older than the Stale_Threshold, THEN THE Recommendation_Engine SHALL treat that Candidate_ED's wait time as unavailable.
3. IF a Wait_Time_Source fetch fails or returns a parse error, THEN THE Backend_Service SHALL use the most recent cached Wait_Time_Records for that Wait_Time_Source, subject to the Stale_Threshold in criterion 2.
4. IF a Wait_Time_Source fetch fails and no cached Wait_Time_Records exist for that Wait_Time_Source, THEN THE Backend_Service SHALL process the Search_Request in global mode as defined in Requirement 8 and include a notice that official wait times are unavailable.
5. IF a Wait_Time_Source fetch fails or returns a parse error, THEN THE Backend_Service SHALL record an operational log entry and increment a failure metric that identifies the Wait_Time_Source.
6. WHEN the Recommendation_Engine treats any Candidate_ED's wait time as unavailable, THE Web_Client SHALL label that Candidate_ED "Wait time not available".

### Requirement 7: Recommend an ED inside a Service_Area

**User Story:** As a User inside a Service_Area, I want the app to recommend the ED where I am likely to be seen soonest after travel, so that I spend the least total time before treatment.

#### Acceptance Criteria

1. WHEN processing a Search_Request in Service_Area mode, THE Backend_Service SHALL select as Candidate_EDs the EDs from the Wait_Time_Records within the Candidate_Radius of the User_Location, ordered by straight-line distance and limited to Max_Candidates.
2. WHEN the Candidate_ED list is built, THE Backend_Service SHALL obtain the Travel_Time from the User_Location to every Candidate_ED in a single Route_Matrix_Request with driving mode and traffic-aware routing.
3. WHEN at least one Candidate_ED has both a non-stale wait time and a Travel_Time, THE Recommendation_Engine SHALL select as the Recommended_ED the Candidate_ED with the lowest Total_Time_Estimate.
4. WHEN two or more Candidate_EDs share the lowest Total_Time_Estimate, THE Recommendation_Engine SHALL select the Candidate_ED with the lower Travel_Time.
5. IF no Candidate_ED has both a non-stale wait time and a Travel_Time, THEN THE Recommendation_Engine SHALL select the Candidate_ED with the lowest Travel_Time and state in the Recommendation_Reason that wait times were not used.
6. IF no ED lies within the Candidate_Radius of the User_Location, THEN THE Backend_Service SHALL process the Search_Request in global mode as defined in Requirement 8.
7. THE Recommendation_Engine SHALL produce a Recommended_ED whose Total_Time_Estimate is less than or equal to the Total_Time_Estimate of every other Candidate_ED that has a non-stale wait time and a Travel_Time.
8. THE Web_Client SHALL display a Recommendation_Reason for the Recommended_ED that states the published wait time, the Travel_Time, and the Total_Time_Estimate in minutes.
9. THE Web_Client SHALL display the other Candidate_EDs below the Recommended_ED, each with its wait time, Travel_Time, and Total_Time_Estimate, in ascending order of Total_Time_Estimate followed by Candidate_EDs with unavailable wait times in ascending order of Travel_Time.
10. THE Recommendation_Engine SHALL NOT select as the Recommended_ED an ED that has a restriction in the Service_Area_Registry.
11. THE Web_Client SHALL display EDs that have a restriction after all unrestricted Candidate_EDs, each labelled with the group it serves.
12. THE Web_Client and the Recommendation_Reason SHALL describe each published wait time using the measure the Wait_Time_Source publishes (for WA, the average waiting time for triage category 4 patients).

### Requirement 8: Recommend an ED outside a Service_Area

**User Story:** As a User anywhere in the world without published wait times, I want the app to show me the nearest EDs by travel time, so that I can still get to care quickly.

#### Acceptance Criteria

1. WHEN processing a Search_Request in global mode, THE Backend_Service SHALL obtain from the Mapping_Provider the 5 hospitals with an emergency department nearest to the User_Location.
2. WHEN the global-mode Candidate_ED list is built, THE Backend_Service SHALL obtain the Travel_Time from the User_Location to every Candidate_ED in a single Route_Matrix_Request with driving mode and traffic-aware routing.
3. WHEN at least one global-mode Candidate_ED has a Travel_Time, THE Recommendation_Engine SHALL select as the Recommended_ED the Candidate_ED with the lowest Travel_Time.
4. THE Web_Client SHALL display a Recommendation_Reason for a global-mode Recommended_ED that states the Travel_Time and that no official wait times are published for the User's area.
5. THE Web_Client SHALL display the global-mode Candidate_EDs in ascending order of Travel_Time, each with its name, address, and Travel_Time.
6. IF the Mapping_Provider returns fewer than 5 Candidate_EDs, THEN THE Web_Client SHALL display the Candidate_EDs returned.
7. IF the Mapping_Provider returns no Candidate_ED for the User_Location, THEN THE Web_Client SHALL display a message that no emergency department was found nearby and display the Emergency_Call_Button as the primary action.

### Requirement 9: Open directions in the default mapping application

**User Story:** As a User, I want one tap to start navigation to the recommended ED, so that I can leave immediately.

#### Acceptance Criteria

1. WHEN the Web_Client displays a Recommended_ED, THE Web_Client SHALL display the question "Get directions?" with a single primary action to start directions.
2. WHEN the User selects the directions action on an iOS device, THE Directions_Launcher SHALL open an Apple Maps link with the Recommended_ED as the destination.
3. WHEN the User selects the directions action on an Android device, THE Directions_Launcher SHALL open a geo intent or Google Maps navigation link with the Recommended_ED as the destination, so that Android opens the default mapping application.
4. WHEN the User selects the directions action on any other platform, THE Directions_Launcher SHALL open the Google Maps web directions URL with the Recommended_ED as the destination.
5. WHEN the User selects any other Candidate_ED in the list, THE Web_Client SHALL offer the same directions action for that Candidate_ED.
6. THE Directions_Launcher SHALL use the ED's latitude, longitude, and name as the destination in every generated link.

### Requirement 10: Emergency call option and disclaimer

**User Story:** As a User who may be facing a life-threatening emergency, I want a clear way to call emergency services, so that I do not drive when I should call an ambulance.

#### Acceptance Criteria

1. THE Web_Client SHALL display the Emergency_Call_Button on every screen in a position visible without scrolling.
2. WHEN the User_Location falls inside a Service_Area, THE Emergency_Call_Button SHALL dial the emergency number defined for that Service_Area in the Service_Area_Registry (000 for Australian Service_Areas).
3. WHEN the User_Location falls outside every Service_Area and the country of the User_Location is known, THE Emergency_Call_Button SHALL dial the emergency number configured for that country.
4. IF the User_Location is not yet known or the country has no configured emergency number, THEN THE Emergency_Call_Button SHALL dial 112 and the Web_Client SHALL display a note advising the User to use their local emergency number.
5. THE Web_Client SHALL display the Disclaimer on the start screen and on the recommendation screen.
6. THE Web_Client SHALL display the Disclaimer in text no smaller than the body text of the screen.

### Requirement 11: Simple, minimal user experience

**User Story:** As a stressed User, I want very few choices and short instructions, so that I can act without reading or thinking much.

#### Acceptance Criteria

1. THE Web_Client SHALL display no more than 2 primary actions on any screen, in addition to the Emergency_Call_Button.
2. THE Web_Client SHALL complete the path from the start screen to opened directions in no more than 2 taps when location permission is granted.
3. THE Web_Client SHALL show instructions on each screen in no more than 2 sentences.
4. THE Web_Client SHALL meet WCAG 2.2 level AA for colour contrast, touch-target size, and screen-reader labels.
5. THE Web_Client SHALL display times in whole minutes and distances in the unit system used in the User's country.
6. WHEN the Web_Client displays a recommendation, THE Web_Client SHALL provide a single action to repeat the search from the current User_Location.

### Requirement 12: Performance on mobile networks

**User Story:** As a User on a mobile connection, I want the app to load and respond fast, so that it does not delay getting to care.

#### Acceptance Criteria

1. WHEN the ED_Finder URL is loaded over a 4G mobile connection, THE Web_Client SHALL display the start screen within 2 seconds at the 75th percentile.
2. THE Web_Client SHALL deliver an initial page payload no larger than 200 KB compressed.
3. WHEN the Backend_Service receives a Search_Request with a User_Location, THE Backend_Service SHALL return a recommendation within 5 seconds at the 95th percentile.
4. IF the Backend_Service has not returned a recommendation within 15 seconds, THEN THE Web_Client SHALL display a message that the search is taking longer than expected and offer a retry action.

### Requirement 13: Privacy

**User Story:** As a User, I want my location to be used only for my search, so that I am not tracked.

#### Acceptance Criteria

1. THE Backend_Service SHALL use the User_Location only to process the Search_Request that contains the User_Location.
2. THE Backend_Service SHALL discard the User_Location when the Search_Request completes and retain no record that links a User_Location to a client.
3. THE Backend_Service SHALL exclude the User_Location and the Manual_Location_Entry text from operational logs, metrics, and decision records. Traces defined in Requirement 17 may contain the User_Location, subject to the retention, encryption, and access limits in Requirement 17.
4. THE Web_Client SHALL load no third-party analytics, advertising, or tracking scripts.
5. THE Web_Client SHALL set no cookies and store no User_Location in browser storage.
6. THE ED_Finder SHALL transmit every request between the Web_Client and the Backend_Service over HTTPS.
7. THE Web_Client SHALL provide a privacy statement, reachable from every screen, that describes how the User_Location is used.

### Requirement 14: Abuse protection and API key security

**User Story:** As the operator of a free public service, I want to prevent abuse of the paid mapping APIs, so that costs stay predictable and the service stays available.

#### Acceptance Criteria

1. THE Backend_Service SHALL hold the Mapping_Provider API credentials server-side in a managed secret store and exclude the credentials from every response sent to the Web_Client.
2. THE ED_Finder SHALL perform every Mapping_Provider call from the Backend_Service.
3. IF a single client exceeds 10 Search_Requests within 10 minutes, THEN THE Rate_Limiter SHALL reject further Search_Requests from that client for the rest of the window with an HTTP 429 response.
4. WHEN the Rate_Limiter rejects a Search_Request, THE Web_Client SHALL display a message asking the User to wait and display the Emergency_Call_Button as the primary action.
5. IF the total number of Mapping_Provider calls in a calendar day reaches the configured daily quota, THEN THE Backend_Service SHALL stop calling the Mapping_Provider, return Service_Area recommendations ranked by published wait time and straight-line distance, and include a notice that travel times are unavailable.
6. THE Backend_Service SHALL validate every Search_Request, rejecting latitudes outside -90 to 90, longitudes outside -180 to 180, and Manual_Location_Entry text longer than 100 characters, with an HTTP 400 response.
7. THE Backend_Service SHALL accept Search_Requests only from the ED_Finder web origin through a restrictive CORS policy.

### Requirement 15: Cost, hosting, and operations

**User Story:** As the operator, I want the service to run on AWS Amplify within the free tier where possible, so that it can stay free for everyone.

#### Acceptance Criteria

1. THE ED_Finder SHALL be hosted and deployed with AWS Amplify, with all AWS resources defined as infrastructure as code in the ap-southeast-2 Region.
2. THE ED_Finder SHALL use AWS resource names and descriptions that contain hyphens and no em dash characters.
3. THE Backend_Service SHALL reuse the Wait_Time_Cache across all Users so that the number of Wait_Time_Source fetches is independent of the number of Search_Requests.
4. THE Backend_Service SHALL emit metrics for Search_Request count, Mapping_Provider call count, Wait_Time_Source failures, and Rate_Limiter rejections.
5. WHEN the daily Mapping_Provider call count reaches 80 percent of the configured daily quota, THE Backend_Service SHALL send an alert to the operator.
6. THE ED_Finder SHALL include an AWS Budgets alert that notifies the operator when forecast monthly AWS cost exceeds a configured threshold.
7. THE IAM role used by the Amplify app SHALL allow invoking only the ED_Finder AgentCore Gateway, updating only the ED_Finder rate-limit and quota counters, and publishing metrics only to the ED_Finder metric namespace.

### Requirement 16: Google Maps attribution

**User Story:** As the operator, I want every Google Maps result shown with the attribution Google requires, so that ED_Finder complies with the Google Maps Platform terms.

#### Acceptance Criteria

1. WHEN the Web_Client displays a Travel_Time or distance from a Route_Matrix_Request, THE Web_Client SHALL display the Google Maps logo in the same container as those values, or the text "Google Maps" where the logo does not fit.
2. WHEN the Web_Client displays EDs returned by the Google Maps MCP server, THE Web_Client SHALL display, directly after those EDs, one link per returned attribution entry, using the entry's title as the link text and its URL as the link target, within one user interaction.
3. THE Web_Client SHALL render the text "Google Maps" unmodified, on one line, untranslated (with the HTML attribute translate="no"), at weight 400 and 12 to 16 sp, in a colour with at least 4.5:1 contrast against its background.
4. THE Backend_Service SHALL take attribution titles and URLs from the Mapping_Provider tool results and not from model-generated text.
5. THE Web_Client SHALL display Google Maps content in a container visually separated from government wait-time data, and SHALL label government wait-time data with its publishing agency.
6. THE Backend_Service SHALL NOT cache Travel_Times or Google Maps place details beyond the Search_Request that obtained them.

### Requirement 17: Tracing and agent explainability

**User Story:** As the operator, I want to trace any recommendation back through the tool calls and data that produced it, so that I can explain what was recommended and why, and find defects.

Changed 2026-12-06: the Search API runs a fixed tool pipeline instead of an AgentCore harness agent loop (design section 2), so criteria 1 to 4 no longer refer to the harness or a model.

#### Acceptance Criteria

1. WHEN the Backend_Service receives a Search_Request, THE Backend_Service SHALL assign a unique Search_Reference and record it with every log line and decision record for that Search_Request.
2. THE Backend_Service SHALL propagate trace context from the Search_Request handler to every Gateway tool call, so that the Gateway and Lambda calls for one Search_Request share one trace identifier.
3. THE ED_Finder SHALL record every tool call result used for a recommendation and every AgentCore Policy denial made while processing a Search_Request.
4. WHEN the Backend_Service returns a recommendation, THE Backend_Service SHALL write a decision record containing the Search_Reference, mode, Candidate_EDs, wait times with source timestamps, Travel_Times, ranking output, Recommendation_Reason, pipeline version, and any Policy denials, and SHALL exclude the User_Location from the decision record.
5. THE ED_Finder SHALL retain traces for 30 days and decision records for 1 year.
6. THE ED_Finder SHALL encrypt traces with a customer managed key and allow only an auditor role, assumed with multi-factor authentication, to read traces and decision records.
7. THE Web_Client SHALL display the Search_Reference on the recommendation screen.
8. FOR ALL decision records, the Recommended_ED SHALL equal the first ED in the recorded ranking output.
