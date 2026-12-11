import type { Card } from './card';
import type { PracticeRecord } from './review-model';
import type { ReviewPreferences } from './review-scoring';
import type { MoveAssessment, ReviewEvent, ReviewMove } from './review-types';

type PracticeResult = Extract<ReviewEvent, { type: 'REVIEW_PRACTICE_RESULT' }>;

/** Owns exercise state and feedback while the review controller handles navigation and engine jobs. */
export class ReviewPractice {
    private exercise?: { ply: number; state: 'answering' | 'revealed' | 'solved' };

    constructor(
        private card: Pick<Card, 'host' | 'learning'>,
        private record: (ply: number, outcome: PracticeRecord['outcome']) => void,
    ) {}

    get ply() { return this.exercise?.ply; }
    get canCheck() { return this.exercise?.state === 'answering'; }

    start(move: ReviewMove, assessment: MoveAssessment, preferences: ReviewPreferences) {
        this.card.learning.update(move, assessment, preferences);
        this.card.learning.resetForm();
        if (!this.card.learning.start()) return false;
        this.exercise = { ply: move.ply, state: 'answering' };
        this.card.host.setAttribute('data-practice', '');
        return true;
    }

    stop() {
        this.exercise = undefined;
        this.card.learning.stop();
        this.card.host.removeAttribute('data-practice');
    }

    showBoardNote(showingExercisePosition: boolean) {
        this.card.learning.boardNote(showingExercisePosition
            ? 'The website board shows the exercise position.'
            : "The exercise starts one move earlier than the board. Use the website's previous-move control to view it; your answer is checked from that earlier position.");
    }

    skip() {
        if (this.exercise && this.exercise.state !== 'solved') this.record(this.exercise.ply, 'skipped');
    }

    reveal() {
        if (this.exercise?.state === 'answering') {
            this.record(this.exercise.ply, 'revealed');
            this.exercise.state = 'revealed';
        }
        this.card.learning.reveal();
    }

    startCheck() {
        this.card.learning.setPending(true);
        this.card.learning.message('Checking your move with a deeper engine search...');
    }

    checkFailed(message: string) {
        this.card.learning.setPending(false);
        this.card.learning.message(message);
    }

    handleResult(event: PracticeResult) {
        const exercise = this.exercise;
        if (!exercise || event.ply !== exercise.ply) return false;
        this.card.learning.setPending(false);
        // An uncertain search leaves the exercise open without recording an attempt.
        if (event.uncertain) {
            this.card.learning.message('The searches disagree. This answer needs deeper analysis and will not count toward your progress.');
        } else if (event.accepted) {
            exercise.state = 'solved';
            this.card.learning.message("Good solution. This move keeps the position close to the engine's preferred continuation.");
            this.record(exercise.ply, this.card.learning.hinted ? 'hinted' : 'solved');
            this.card.learning.complete();
        } else {
            this.card.learning.message('There is a stronger move. Compare forcing replies, try a hint, or enter another answer.');
            this.record(exercise.ply, 'missed');
        }
        return true;
    }
}
