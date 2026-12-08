package com.example.dontchaoda

import androidx.compose.ui.geometry.Rect
import com.example.dontchaoda.screens.HazardBox
import com.example.dontchaoda.screens.RecommendationEntity
import com.example.dontchaoda.screens.Risk
import com.example.dontchaoda.screens.RoomEntity
import com.example.dontchaoda.screens.ScanDao
import com.example.dontchaoda.screens.ScanEntity
import com.example.dontchaoda.screens.ScanWithRecommendations
import com.example.dontchaoda.viewmodel.AppViewModel
import com.example.dontchaoda.viewmodel.AuthGateway
import com.example.dontchaoda.viewmodel.SavedScan
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test

/**
 * Regression suite: pins down current business rules (risk scoring boundaries, hazard-to-
 * recommendation mapping, input validation) so an unintended behaviour change fails CI.
 * If a rule changes on purpose, update the expected values here in the same change.
 */
class AppViewModelRegressionTest {

    @get:Rule
    val mainDispatcherRule = MainDispatcherRule()

    private lateinit var auth: RecordingAuthGateway
    private lateinit var viewModel: AppViewModel

    @Before
    fun setup() {
        auth = RecordingAuthGateway()
        viewModel = AppViewModel(
            scanDao = NoOpScanDao(),
            authGateway = auth,
            enableRoomPersistence = false
        )
    }

    private fun hazard(label: String, risk: Risk) = HazardBox(label, risk, Rect.Zero)

    // ---- Risk scoring -------------------------------------------------------------------

    @Test
    fun riskScoring_matchesExpectedScoreAndLevelForEachCombination() {
        data class Case(val risks: List<Risk>, val score: Int, val level: String)

        val cases = listOf(
            Case(emptyList(), 0, "safe"),
            Case(listOf(Risk.SAFE), 0, "low"),
            Case(listOf(Risk.MEDIUM), 50, "medium"),
            Case(listOf(Risk.HIGH), 100, "high"),
            Case(listOf(Risk.HIGH, Risk.MEDIUM), 75, "high"),
            Case(listOf(Risk.MEDIUM, Risk.SAFE), 25, "low"),
            Case(listOf(Risk.HIGH, Risk.SAFE), 50, "medium"),
            Case(listOf(Risk.HIGH, Risk.SAFE, Risk.SAFE), 33, "low"),
            Case(listOf(Risk.HIGH, Risk.HIGH, Risk.SAFE), 66, "medium"),
            Case(listOf(Risk.HIGH, Risk.HIGH, Risk.MEDIUM), 83, "high"),
        )

        cases.forEach { case ->
            viewModel.updateScanResults(case.risks.mapIndexed { i, r -> hazard("Hazard $i", r) })

            assertEquals("score for ${case.risks}", case.score, viewModel.overallRiskScore)
            assertEquals("level for ${case.risks}", case.level, viewModel.overallRiskLevel)
        }
    }

    @Test
    fun riskScoring_levelBoundariesAt40And70() {
        // Average 70 (boundary) -> high; just under -> medium; 40 -> medium; under -> low.
        viewModel.updateScanResults(List(7) { hazard("H$it", Risk.HIGH) } + List(3) { hazard("S$it", Risk.SAFE) })
        assertEquals(70, viewModel.overallRiskScore)
        assertEquals("high", viewModel.overallRiskLevel)

        viewModel.updateScanResults(List(2) { hazard("H$it", Risk.HIGH) } + List(3) { hazard("S$it", Risk.SAFE) })
        assertEquals(40, viewModel.overallRiskScore)
        assertEquals("medium", viewModel.overallRiskLevel)

        viewModel.updateScanResults(List(39) { hazard("H$it", Risk.HIGH) } + List(61) { hazard("S$it", Risk.SAFE) })
        assertEquals(39, viewModel.overallRiskScore)
        assertEquals("low", viewModel.overallRiskLevel)
    }

    @Test
    fun updateScanResults_replacesPreviousResults() {
        viewModel.updateScanResults(listOf(hazard("Fire hazard", Risk.HIGH)))
        viewModel.updateScanResults(listOf(hazard("Frayed wire", Risk.MEDIUM)))

        assertEquals(1, viewModel.currentScanResults.size)
        assertEquals("Frayed wire", viewModel.currentScanResults.single().label)
        assertEquals(50, viewModel.overallRiskScore)
    }

    // ---- Recommendations ------------------------------------------------------------------

    @Test
    fun recommendations_mapEveryKnownHazardToItsAdvice() {
        val expected = mapOf(
            "Fire hazard" to "Fire Safety",
            "Frayed wire" to "Fix Damaged Wires",
            "Flammables" to "Store Flammable Items Safely",
            "Storage obstruction" to "Clear Pathways",
        )

        expected.forEach { (hazardLabel, title) ->
            viewModel.updateScanResults(listOf(hazard(hazardLabel, Risk.MEDIUM)))
            val recs = viewModel.getRecommendationsForRoom("Kitchen")

            assertEquals("recommendations for $hazardLabel", listOf(title), recs.map { it.title })
            assertEquals(hazardLabel, recs.single().hazard)
        }
    }

    @Test
    fun recommendations_stripConfidenceSuffixAndDeduplicate() {
        viewModel.updateScanResults(
            listOf(
                hazard("Fire hazard (0.91)", Risk.HIGH),
                hazard("Fire hazard (0.75)", Risk.HIGH),
                hazard("Storage obstruction (0.60)", Risk.MEDIUM),
            )
        )

        val recs = viewModel.getRecommendationsForRoom("Kitchen")

        assertEquals(listOf("Fire Safety", "Clear Pathways"), recs.map { it.title })
        assertEquals(listOf("Fire hazard", "Storage obstruction"), recs.map { it.hazard })
    }

    @Test
    fun recommendations_areCaseInsensitiveAndIgnoreUnknownHazards() {
        viewModel.updateScanResults(
            listOf(hazard("FRAYED WIRE", Risk.MEDIUM), hazard("Loose rug", Risk.MEDIUM))
        )

        val recs = viewModel.getRecommendationsForRoom("Kitchen")

        assertEquals(listOf("Fix Damaged Wires"), recs.map { it.title })
    }

    @Test
    fun recommendations_useLatestSavedScanWhenNoLiveResults() {
        viewModel.roomScans["Garage"] = mutableListOf(
            SavedScan("02 Apr 2026, 09:00", 100, listOf("Flammables")),
            SavedScan("01 Apr 2026, 09:00", 50, listOf("Frayed wire")),
        )

        val recs = viewModel.getRecommendationsForRoom("Garage")

        assertEquals(listOf("Store Flammable Items Safely"), recs.map { it.title })
        assertTrue(viewModel.getRecommendationsForRoom("Unknown Room").isEmpty())
    }

    // ---- Validation ------------------------------------------------------------------------

    @Test
    fun login_rejectsMalformedEmailsWithoutCallingBackend() {
        val invalid = listOf("plainaddress", "@no-local.com", "user@", "user@domain", "user@domain.c", "a b@c.com")

        invalid.forEach { email ->
            var message: String? = null
            viewModel.login(email, "secret123") { _, msg -> message = msg }
            assertEquals("message for '$email'", "Please enter a valid email address", message)
        }
        assertEquals(0, auth.loginCalls)
    }

    @Test
    fun register_normalisesEmailBeforeCallingBackend() {
        viewModel.register("  User@Example.COM ", "secret123") { _, _ -> }

        assertEquals("user@example.com", auth.lastEmail)
        assertEquals("user@example.com", viewModel.email)
    }

    @Test
    fun register_rejectsBlankPassword() {
        var message: String? = null
        viewModel.register("user@example.com", "      ") { _, msg -> message = msg }

        assertEquals("Password cannot be empty", message)
        assertEquals(0, auth.registerCalls)
    }

    @Test
    fun register_acceptsExactlySixCharacterPassword() {
        var ok: Boolean? = null
        viewModel.register("user@example.com", "123456") { success, _ -> ok = success }

        assertTrue(ok == true)
    }

    // ---- Rooms ----------------------------------------------------------------------------

    @Test
    fun addRoom_ignoresBlankDuplicateAndLoggedOutAdds() {
        val before = viewModel.rooms.toList()

        viewModel.addRoom("Balcony") // not logged in -> ignored
        assertEquals(before, viewModel.rooms.toList())

        viewModel.email = "user@example.com"
        viewModel.addRoom("   ")
        viewModel.addRoom("Kitchen") // default room already present
        assertEquals(before, viewModel.rooms.toList())

        viewModel.addRoom("  Balcony  ")
        assertEquals("Balcony", viewModel.rooms.last())
    }

    @Test
    fun renameRoom_movesHistoryAndFixedHazardsAndRejectsCollisions() {
        viewModel.email = "user@example.com"
        viewModel.roomScans["Garage"] = mutableListOf(SavedScan("d", 50, listOf("Frayed wire")))
        viewModel.roomFixedHazards["Garage"] = mutableListOf("Fire hazard")

        viewModel.renameRoom("Garage", "Kitchen") // collides with existing room
        assertTrue(viewModel.rooms.contains("Garage"))

        viewModel.renameRoom("Garage", "Workshop")
        assertFalse(viewModel.rooms.contains("Garage"))
        assertNull(viewModel.roomScans["Garage"])
        assertEquals(listOf("Frayed wire"), viewModel.roomScans["Workshop"]?.single()?.hazards)
        assertEquals(listOf("Fire hazard"), viewModel.roomFixedHazards["Workshop"])
    }

    // ---- Reminders ------------------------------------------------------------------------

    @Test
    fun reminders_addHazardRecheckOnlyForMediumOrHighRisk() {
        viewModel.updateScanResults(listOf(hazard("Rug", Risk.SAFE)))
        viewModel.generateReminders()
        assertFalse(viewModel.reminders.any { it.title == "Hazard Recheck" })

        viewModel.updateScanResults(listOf(hazard("Frayed wire", Risk.MEDIUM)))
        viewModel.generateReminders()
        viewModel.generateReminders()
        assertEquals(1, viewModel.reminders.count { it.title == "Hazard Recheck" })
        assertEquals(3, viewModel.reminderCount)
    }
}

private class RecordingAuthGateway : AuthGateway {
    override var currentUserEmail: String? = null
    var loginCalls = 0
    var registerCalls = 0
    var lastEmail: String? = null

    override fun register(email: String, password: String, onResult: (Boolean, Exception?) -> Unit) {
        registerCalls++
        lastEmail = email
        currentUserEmail = email
        onResult(true, null)
    }

    override fun login(email: String, password: String, onResult: (Boolean, Exception?) -> Unit) {
        loginCalls++
        lastEmail = email
        currentUserEmail = email
        onResult(true, null)
    }

    override fun logout() {
        currentUserEmail = null
    }
}

private class NoOpScanDao : ScanDao {
    override fun getAllRoomsForUser(ownerEmail: String): Flow<List<RoomEntity>> = flowOf(emptyList())
    override suspend fun insertRoom(room: RoomEntity): Long = 1L
    override suspend fun renameRoom(ownerEmail: String, oldName: String, newName: String) = Unit
    override suspend fun renameScansRoom(ownerEmail: String, oldName: String, newName: String) = Unit
    override fun getScansForRoom(ownerEmail: String, roomName: String): Flow<List<ScanEntity>> = flowOf(emptyList())
    override suspend fun getLatestScanForRoom(ownerEmail: String, roomName: String): ScanEntity? = null
    override suspend fun insertScan(scan: ScanEntity): Long = 1L
    override suspend fun updateScan(scan: ScanEntity) = Unit
    override fun getAllScansForUser(ownerEmail: String): Flow<List<ScanEntity>> = flowOf(emptyList())
    override suspend fun deleteScan(scan: ScanEntity) = Unit
    override suspend fun insertRecommendations(recommendations: List<RecommendationEntity>) = Unit
    override suspend fun getRecommendationsForScan(scanId: Int): List<RecommendationEntity> = emptyList()
    override suspend fun deleteRecommendationsForScan(scanId: Int) = Unit
    override suspend fun getScanWithRecommendations(scanId: Int): ScanWithRecommendations? = null
    override fun getScansWithRecommendationsForRoom(ownerEmail: String, roomName: String): Flow<List<ScanWithRecommendations>> = flowOf(emptyList())
}
