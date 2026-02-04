import {type FormEvent, useEffect, useState} from 'react'
import Navbar from "~/components/Navbar";
import FileUploader from "~/components/FileUploader";
import {usePuterStore} from "~/lib/puter";
import {useNavigate} from "react-router";
import {convertPdfToImage} from "~/lib/pdf2img";
import {generateUUID} from "~/lib/utils";
import {prepareInstructions} from "../../constants";

const Upload = () => {
    const { auth, isLoading, puterReady, fs, ai, kv } = usePuterStore();
    const navigate = useNavigate();
    const [isProcessing, setIsProcessing] = useState(false);
    const [statusText, setStatusText] = useState('');
    const [statusKind, setStatusKind] = useState<'info' | 'error'>('info');
    const [file, setFile] = useState<File | null>(null);

    useEffect(() => {
        if(!isLoading && !auth.isAuthenticated) navigate(`/auth?next=/upload`);
    }, [isLoading, auth.isAuthenticated, navigate]);

    const handleFileSelect = (file: File | null) => {
        setFile(file)
        if (file) {
            setStatusText('');
            setStatusKind('info');
        }
    }

    const handleAnalyze = async ({ companyName, jobTitle, jobDescription, file }: { companyName: string, jobTitle: string, jobDescription: string, file: File  }) => {
        setIsProcessing(true);
        const fail = (message: string) => {
            setStatusKind('error');
            setStatusText(message);
            setIsProcessing(false);
        };

        const getContentText = (content: unknown) => {
            if (typeof content === "string") return content;
            if (Array.isArray(content)) {
                return content
                    .map((part) => {
                        if (typeof part === "string") return part;
                        if (part && typeof part === "object") {
                            const maybeText = (part as { text?: string }).text;
                            if (typeof maybeText === "string") return maybeText;
                        }
                        return "";
                    })
                    .join("");
            }
            return "";
        };

        const extractJson = (text: string) => {
            const start = text.indexOf("{");
            const end = text.lastIndexOf("}");
            if (start === -1 || end === -1 || end <= start) return null;
            return text.slice(start, end + 1);
        };

        const parseFeedbackFromResponse = (response: AIResponse | undefined) => {
            if (!response) {
                return { feedback: null as Feedback | null, error: "No AI response" };
            }
            const feedbackText = getContentText(response.message?.content);
            const jsonText = extractJson(feedbackText);
            if (!jsonText) {
                return { feedback: null as Feedback | null, error: "Missing JSON" };
            }
            try {
                return { feedback: JSON.parse(jsonText) as Feedback, error: "" };
            } catch (err) {
                console.error("Failed to parse AI response JSON:", err, jsonText);
                return { feedback: null as Feedback | null, error: "Invalid JSON" };
            }
        };

        const withTimeout = async <T,>(promise: Promise<T>, ms: number) => {
            let timer: number | undefined;
            const timeoutPromise = new Promise<never>((_, reject) => {
                timer = window.setTimeout(() => {
                    reject(new Error("AI response timed out"));
                }, ms);
            });
            try {
                return await Promise.race([promise, timeoutPromise]);
            } finally {
                if (timer) window.clearTimeout(timer);
            }
        };

        try {
            setStatusKind('info');
            setStatusText('Uploading the file...');
            const uploadedFile = await fs.upload([file]);
            if(!uploadedFile) return fail('Error: Failed to upload file');

            setStatusText('Converting to image...');
            const imageFile = await convertPdfToImage(file);
            if(!imageFile.file) return fail('Error: Failed to convert PDF to image');

            setStatusText('Uploading the image...');
            const uploadedImage = await fs.upload([imageFile.file]);
            if(!uploadedImage) return fail('Error: Failed to upload image');

            setStatusText('Preparing data...');
            const uuid = generateUUID();
            const data = {
                id: uuid,
                resumePath: uploadedFile.path,
                imagePath: uploadedImage.path,
                companyName, jobTitle, jobDescription,
                feedback: '',
            }
            await kv.set(`resume:${uuid}`, JSON.stringify(data));

            setStatusText('Analyzing...');

            let feedbackResponse: AIResponse | undefined;
            try {
                feedbackResponse = await withTimeout(
                    ai.feedback(
                        uploadedFile.path,
                        prepareInstructions({ jobTitle, jobDescription })
                    ),
                    90000
                );
            } catch (err) {
                console.error("Primary AI feedback failed:", err);
            }

            let parsed = parseFeedbackFromResponse(feedbackResponse);

            if (!parsed.feedback) {
                setStatusText('Analyzing (fallback)...');
                try {
                    const resumeText = await withTimeout(
                        ai.img2txt(imageFile.file),
                        90000
                    );
                    if (!resumeText) {
                        return fail('Error: Failed to extract text from resume');
                    }
                    const prompt =
                        `${prepareInstructions({ jobTitle, jobDescription })}\n\n` +
                        `Resume text:\n${resumeText}\n\n` +
                        "Return JSON only.";
                    const fallbackResponse = await withTimeout(
                        ai.chat(prompt),
                        90000
                    );
                    parsed = parseFeedbackFromResponse(fallbackResponse);
                } catch (err) {
                    console.error("Fallback AI analysis failed:", err);
                }
            }

            if (!parsed.feedback) {
                const reason = parsed.error ? ` (${parsed.error})` : "";
                return fail(`Error: Failed to analyze resume${reason}`);
            }

            data.feedback = parsed.feedback;

            await kv.set(`resume:${uuid}`, JSON.stringify(data));
            setStatusText('Analysis complete, redirecting...');
            console.log(data);
            navigate(`/resume/${uuid}`);
        } catch (err) {
            console.error("Analyze failed:", err);
            const message =
                err instanceof Error ? err.message : "Analyze failed. Please try again.";
            fail(`Error: ${message}`);
        }
    }

    const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        const form = e.currentTarget.closest('form');
        if(!form) return;
        const formData = new FormData(form);

        const companyName = formData.get('company-name') as string;
        const jobTitle = formData.get('job-title') as string;
        const jobDescription = formData.get('job-description') as string;

        if(!file) return;

        handleAnalyze({ companyName, jobTitle, jobDescription, file });
    }

    return (
        <main className="bg-[url('/images/bg-main.svg')] bg-cover">
            <Navbar />

            <section className="main-section">
                <div className="page-heading py-16">
                    <h1>Smart feedback for your dream job</h1>
                    {isProcessing ? (
                        <>
                            <h2>{statusText}</h2>
                            <img src="/images/resume-scan.gif" className="w-full" />
                        </>
                    ) : (
                        <h2 className={statusKind === 'error' ? 'text-red-600' : ''}>
                            {statusKind === 'error' && statusText
                                ? statusText
                                : 'Drop your resume for an ATS score and improvement tips'}
                        </h2>
                    )}
                    {!isProcessing && (
                        <form id="upload-form" onSubmit={handleSubmit} className="flex flex-col gap-4 mt-8">
                            <div className="form-div">
                                <label htmlFor="company-name">Company Name</label>
                                <input type="text" name="company-name" placeholder="Company Name" id="company-name" />
                            </div>
                            <div className="form-div">
                                <label htmlFor="job-title">Job Title</label>
                                <input type="text" name="job-title" placeholder="Job Title" id="job-title" />
                            </div>
                            <div className="form-div">
                                <label htmlFor="job-description">Job Description</label>
                                <textarea rows={5} name="job-description" placeholder="Job Description" id="job-description" />
                            </div>

                            <div className="form-div">
                                <label htmlFor="uploader">Upload Resume</label>
                                <FileUploader onFileSelect={handleFileSelect} />
                            </div>

                            <button
                                className="primary-button disabled:opacity-60"
                                type="submit"
                                disabled={isProcessing || isLoading || !puterReady || !auth.isAuthenticated}
                            >
                                Analyze Resume
                            </button>
                        </form>
                    )}
                </div>
            </section>
        </main>
    )
}
export default Upload
