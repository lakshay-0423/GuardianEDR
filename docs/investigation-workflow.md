# Investigation workflow

1. Open an owned Alert, Detection, or Correlation Finding and select **Create investigation case**. Give the case a title and confirm creation. The original finding is linked automatically. The case list also supports creating an empty case for a specified owned endpoint.
2. On the case detail page, use the Alert, Detection, or Correlation Finding section to select another owned finding on the same endpoint. The picker is paginated. Review an Alert's analyst disposition in the associated Alerts table, or open its detail for the original evidence.
3. Use **Timeline** to preview recent associated Events and case actions. Open the full timeline for additional pages, filters, and UTC timestamp details. Open the endpoint context for device identity and connectivity.
4. Record analyst notes as plain text. Confirm additions before saving, then use **Activity history** to review the recorded action and revision.
5. Change the case status from **Overview**. When removing an association, confirm the action. The original finding and its evidence remain available, and activity preserves the association change. Closing the case leaves all Alert lifecycle statuses and dispositions intact.

## Interpreting correlation evidence

The finding identifies the immutable rule version, evaluation time, two source observations, relationship assessment, strength, and supporting or conflicting metadata as recorded. An executable basename or close timestamps can support a possible association. Strong evidence needs the identity conditions recorded by the evaluator. Missing metadata, conflicting samples, omitted details, and incomplete coverage are presented separately. Open each source Event for its authorized normalized payload and provenance.

The workflow organizes investigation evidence. It does not establish causality, automatically confirm incidents, assign a case risk score, or group findings across endpoints. Documented collector limitations still apply to the observations visible in a case.
