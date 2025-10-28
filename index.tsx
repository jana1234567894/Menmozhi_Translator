/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
// Fix: `LiveSession` is not an exported member of `@google/genai`. It has been removed from the import.
import { GoogleGenAI, LiveServerMessage, Modality, Blob } from '@google/genai';

// Fix: A local `LiveSession` interface is defined for type safety, based on its usage.
interface LiveSession {
    close: () => void;
    sendRealtimeInput: (input: { media: Blob }) => void;
}

// --- Helper functions for Audio Encoding/Decoding (as per guidelines) ---

function encode(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decode(base64: string): Uint8Array {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

async function decodeAudioData(
  data: Uint8Array,
  ctx: AudioContext,
  sampleRate: number,
  numChannels: number,
): Promise<AudioBuffer> {
  const dataInt16 = new Int16Array(data.buffer);
  const frameCount = dataInt16.length / numChannels;
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
}

function createBlob(data: Float32Array): Blob {
    const l = data.length;
    const int16 = new Int16Array(l);
    for (let i = 0; i < l; i++) {
        int16[i] = data[i] < 0 ? data[i] * 32768 : data[i] * 32767;
    }
    return {
        data: encode(new Uint8Array(int16.buffer)),
        mimeType: 'audio/pcm;rate=16000',
    };
}


const App = () => {
    const [isSessionActive, setIsSessionActive] = useState(false);
    const [captureMode, setCaptureMode] = useState<'mic' | 'micAndSystem' | 'system'>('mic');
    const [targetLanguage, setTargetLanguage] = useState('Spanish');
    const [status, setStatus] = useState('Idle. Press "Start Translation" to begin.');
    const [inputTranscript, setInputTranscript] = useState('');
    const [translatedTranscript, setTranslatedTranscript] = useState('');
    const [isTranscriptEnabled, setIsTranscriptEnabled] = useState(false);
    const [conversationHistory, setConversationHistory] = useState<{ source: string; translation: string }[]>([]);

    const sessionPromiseRef = useRef<Promise<LiveSession> | null>(null);
    const streamRef = useRef<MediaStream | null>(null);
    const systemStreamRef = useRef<MediaStream | null>(null);
    const inputAudioContextRef = useRef<AudioContext | null>(null);
    const outputAudioContextRef = useRef<AudioContext | null>(null);
    const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
    const mediaStreamSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);

    // Refs for audio mixing
    const micSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const systemSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);

    const outputSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
    const nextStartTimeRef = useRef<number>(0);
    const transcriptContainerRef = useRef<HTMLDivElement>(null);
    
    // To avoid stale closures, we use refs to store the latest transcript state
    // for the onmessage callback to access.
    const currentInputTranscriptRef = useRef('');
    const currentOutputTranscriptRef = useRef('');

    const cleanup = () => {
        console.log('Cleaning up resources.');
        if (streamRef.current) {
            streamRef.current.getTracks().forEach(track => track.stop());
            streamRef.current = null;
        }
        if (systemStreamRef.current) {
            systemStreamRef.current.getTracks().forEach(track => track.stop());
            systemStreamRef.current = null;
        }
        if (scriptProcessorRef.current) {
            scriptProcessorRef.current.disconnect();
            scriptProcessorRef.current = null;
        }
        if (mediaStreamSourceRef.current) {
            mediaStreamSourceRef.current.disconnect();
            mediaStreamSourceRef.current = null;
        }
        if (micSourceNodeRef.current) {
            micSourceNodeRef.current.disconnect();
            micSourceNodeRef.current = null;
        }
        if (systemSourceNodeRef.current) {
            systemSourceNodeRef.current.disconnect();
            systemSourceNodeRef.current = null;
        }
        if (inputAudioContextRef.current && inputAudioContextRef.current.state !== 'closed') {
            inputAudioContextRef.current.close();
            inputAudioContextRef.current = null;
        }
        if (outputAudioContextRef.current && outputAudioContextRef.current.state !== 'closed') {
            outputAudioContextRef.current.close();
            outputAudioContextRef.current = null;
        }
        outputSourcesRef.current.forEach(source => source.stop());
        outputSourcesRef.current.clear();
        nextStartTimeRef.current = 0;
        currentInputTranscriptRef.current = '';
        currentOutputTranscriptRef.current = '';
    };

    const handleToggleSession = async () => {
        if (isSessionActive) {
            setStatus('Stopping session...');
            if (sessionPromiseRef.current) {
                try {
                    const session = await sessionPromiseRef.current;
                    session.close();
                } catch(e) {
                    console.error("Error closing session:", e);
                }
                sessionPromiseRef.current = null;
            }
            cleanup();
            setIsSessionActive(false);
            setStatus('Idle. Press "Start Translation" to begin.');
            return;
        }

        setIsSessionActive(true);
        setStatus('Initializing...');
        // Clear previous transcripts and history
        setInputTranscript('');
        setTranslatedTranscript('');
        setConversationHistory([]);
        currentInputTranscriptRef.current = '';
        currentOutputTranscriptRef.current = '';

        try {
            let finalStream: MediaStream;
            
            inputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
            
            if (captureMode === 'micAndSystem') {
                setStatus('Requesting screen/tab audio access...');
                systemStreamRef.current = await navigator.mediaDevices.getDisplayMedia({
                    video: true,
                    audio: true,
                });
                if (!systemStreamRef.current.getAudioTracks().length) {
                    systemStreamRef.current.getTracks().forEach(t => t.stop());
                    throw new Error('Audio sharing is required for this mode. Please try again and share audio.');
                }
                
                setStatus('Requesting microphone access...');
                streamRef.current = await navigator.mediaDevices.getUserMedia({ audio: true });

                setStatus('Mixing audio sources...');
                const context = inputAudioContextRef.current;
                const destination = context.createMediaStreamDestination();
                micSourceNodeRef.current = context.createMediaStreamSource(streamRef.current);
                micSourceNodeRef.current.connect(destination);
                systemSourceNodeRef.current = context.createMediaStreamSource(systemStreamRef.current);
                systemSourceNodeRef.current.connect(destination);
                finalStream = destination.stream;

                setStatus('Capturing Mic + System audio. Connecting...');
            } else if (captureMode === 'system') {
                setStatus('Requesting screen/tab audio access...');
                systemStreamRef.current = await navigator.mediaDevices.getDisplayMedia({
                    video: true,
                    audio: true,
                });
                if (!systemStreamRef.current.getAudioTracks().length) {
                    systemStreamRef.current.getTracks().forEach(t => t.stop());
                    throw new Error('Audio sharing is required for this mode. Please try again and share audio.');
                }
                finalStream = systemStreamRef.current;
                setStatus('Capturing System audio. Connecting...');
            } else { // 'mic' mode
                setStatus('Requesting microphone access...');
                streamRef.current = await navigator.mediaDevices.getUserMedia({ audio: true });
                finalStream = streamRef.current;
                setStatus('Microphone access granted. Connecting...');
            }

            outputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
            
            const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
            
            sessionPromiseRef.current = ai.live.connect({
                model: 'gemini-2.5-flash-native-audio-preview-09-2025',
                callbacks: {
                    onopen: () => {
                        console.log('Session opened.');
                        setStatus('Connected! Start speaking now.');

                        if (!inputAudioContextRef.current || !finalStream) return;

                        mediaStreamSourceRef.current = inputAudioContextRef.current.createMediaStreamSource(finalStream);
                        scriptProcessorRef.current = inputAudioContextRef.current.createScriptProcessor(4096, 1, 1);
                        
                        scriptProcessorRef.current.onaudioprocess = (audioProcessingEvent) => {
                            const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
                            const pcmBlob = createBlob(inputData);
                            if (sessionPromiseRef.current) {
                                sessionPromiseRef.current.then((session) => {
                                    session.sendRealtimeInput({ media: pcmBlob });
                                });
                            }
                        };
                        
                        mediaStreamSourceRef.current.connect(scriptProcessorRef.current);
                        scriptProcessorRef.current.connect(inputAudioContextRef.current.destination);
                    },
                    onmessage: async (message: LiveServerMessage) => {
                       if (message.serverContent?.inputTranscription) {
                            const text = message.serverContent.inputTranscription.text;
                            currentInputTranscriptRef.current += text;
                            setInputTranscript(currentInputTranscriptRef.current);
                        }
                        if (message.serverContent?.outputTranscription) {
                            const text = message.serverContent.outputTranscription.text;
                            currentOutputTranscriptRef.current += text;
                            setTranslatedTranscript(currentOutputTranscriptRef.current);
                        }

                        if (message.serverContent?.turnComplete) {
                            const finalInput = currentInputTranscriptRef.current.trim();
                            const finalTranslation = currentOutputTranscriptRef.current.trim();

                            if (finalInput || finalTranslation) {
                                setConversationHistory(prev => [...prev, {
                                    source: finalInput,
                                    translation: finalTranslation
                                }]);
                            }
                            currentInputTranscriptRef.current = '';
                            currentOutputTranscriptRef.current = '';
                        }
                        
                        const base64Audio = message.serverContent?.modelTurn?.parts[0]?.inlineData?.data;
                        if (base64Audio && outputAudioContextRef.current) {
                             const outputAudioContext = outputAudioContextRef.current;
                             nextStartTimeRef.current = Math.max(nextStartTimeRef.current, outputAudioContext.currentTime);

                             const audioBuffer = await decodeAudioData(decode(base64Audio), outputAudioContext, 24000, 1);
                             const source = outputAudioContext.createBufferSource();
                             source.buffer = audioBuffer;
                             source.connect(outputAudioContext.destination);

                             source.addEventListener('ended', () => {
                                outputSourcesRef.current.delete(source);
                             });
                             
                             source.start(nextStartTimeRef.current);
                             nextStartTimeRef.current += audioBuffer.duration;
                             outputSourcesRef.current.add(source);
                        }
                    },
                    onerror: (e: ErrorEvent) => {
                        console.error('Session error:', e);
                        setStatus(`Error: ${e.message}. Please try again.`);
                        cleanup();
                        setIsSessionActive(false);
                    },
                    onclose: () => {
                        console.log('Session closed.');
                        setStatus('Session ended. Press "Start" to translate again.');
                        cleanup();
                        setIsSessionActive(false);
                    },
                },
                config: {
                    responseModalities: [Modality.AUDIO],
                    inputAudioTranscription: {},
                    outputAudioTranscription: {},
                    systemInstruction: `You are an expert translator. Your task is to listen to the user and translate everything they say into ${targetLanguage} in real-time. Respond only with the translated audio.`,
                },
            });

        } catch (error: any) {
            console.error('Failed to start session:', error);
            setStatus(`Error: ${error.message || 'Could not start session.'}`);
            cleanup();
            setIsSessionActive(false);
        }
    };
    
    useEffect(() => {
        // Ensure cleanup happens when the component unmounts
        return () => {
            if (sessionPromiseRef.current) {
                sessionPromiseRef.current.then(session => session.close());
            }
            cleanup();
        };
    }, []);

    useEffect(() => {
        if (transcriptContainerRef.current) {
            const container = transcriptContainerRef.current;
            // A small delay to allow the DOM to update before scrolling
            setTimeout(() => {
                container.scrollTop = container.scrollHeight;
            }, 100);
        }
    }, [conversationHistory, inputTranscript, translatedTranscript, isTranscriptEnabled]);

    const languages = ["Spanish", "French", "German", "Hindi", "Japanese", "Mandarin", "Russian", "English","Tamil","Malayalam","Kannada"];

    return (
        <main>
            <header>
                <h1>Real-Time AI Call Translator</h1>
                <p>Select a language and start the translation to see the magic happen.</p>
            </header>
            <div className="controls">
                <div className="settings-group">
                    <div className="language-selector">
                        <label htmlFor="language">Translate to:</label>
                        <select
                            id="language"
                            value={targetLanguage}
                            onChange={(e) => setTargetLanguage(e.target.value)}
                            disabled={isSessionActive}
                            aria-label="Select target language for translation"
                        >
                            {languages.map(lang => <option key={lang} value={lang}>{lang}</option>)}
                        </select>
                    </div>
                     <div className="capture-mode-selector">
                        <span className="label">Audio Source:</span>
                        <div className="radio-group">
                           <input type="radio" id="mic" name="captureMode" value="mic" checked={captureMode === 'mic'} onChange={() => setCaptureMode('mic')} disabled={isSessionActive} />
                           <label htmlFor="mic" title="Microphone Only">🎙️ Mic Only</label>
                           <input type="radio" id="micAndSystem" name="captureMode" value="micAndSystem" checked={captureMode === 'micAndSystem'} onChange={() => setCaptureMode('micAndSystem')} disabled={isSessionActive} />
                           <label htmlFor="micAndSystem" title="Microphone and System Audio">💻 Mic + System</label>
                           <input type="radio" id="system" name="captureMode" value="system" checked={captureMode === 'system'} onChange={() => setCaptureMode('system')} disabled={isSessionActive} />
                           <label htmlFor="system" title="System Audio Only">🎧 System Only</label>
                        </div>
                    </div>
                </div>
                 <div className="actions-group">
                    <div className="transcript-toggle-container">
                        <label htmlFor="transcriptToggle" className="label">📝 Live Transcript</label>
                        <input
                            type="checkbox"
                            id="transcriptToggle"
                            className="toggle-checkbox"
                            checked={isTranscriptEnabled}
                            onChange={() => setIsTranscriptEnabled(!isTranscriptEnabled)}
                            disabled={isSessionActive}
                        />
                        <label htmlFor="transcriptToggle" className="toggle-label"></label>
                    </div>
                    <button 
                        onClick={handleToggleSession} 
                        className={isSessionActive ? 'active' : ''}
                        aria-pressed={isSessionActive}
                    >
                        {isSessionActive ? 'Stop Translation' : 'Start Translation'}
                    </button>
                </div>
            </div>

            <div className="status-bar" role="status">
                <span className={`status-indicator ${isSessionActive ? 'active' : ''}`}></span>
                <p>{status}</p>
            </div>

            <div className="transcripts">
                <div className="transcript-panel" aria-live="polite" aria-atomic="true">
                    <h2>Live Transcription (Source)</h2>
                    <p>{inputTranscript || '...'}</p>
                </div>
                <div className="transcript-panel" aria-live="polite" aria-atomic="true">
                    <h2>Live Translation ({targetLanguage})</h2>
                    <p>{translatedTranscript || '...'}</p>
                </div>
            </div>

            {isTranscriptEnabled && (
                <div className="full-transcript-panel" ref={transcriptContainerRef}>
                    <h2>Session Transcript</h2>
                    <div className="transcript-history">
                        {conversationHistory.map((turn, index) => (
                            <div key={index} className="transcript-turn">
                                <p className="source-text"><span>You:</span> {turn.source}</p>
                                <p className="translated-text"><span>{targetLanguage}:</span> {turn.translation}</p>
                            </div>
                        ))}
                    </div>
                     {isSessionActive && (inputTranscript || translatedTranscript) && (
                        <div className="transcript-turn current-turn">
                            {inputTranscript && <p className="source-text"><span>You:</span> {inputTranscript}</p>}
                            {translatedTranscript && <p className="translated-text"><span>{targetLanguage}:</span> {translatedTranscript}</p>}
                        </div>
                    )}
                </div>
            )}

             <footer>
                <p>Powered by the Menmozhi</p>
            </footer>
        </main>
    );
};

const root = createRoot(document.getElementById('root')!);
root.render(<App />);